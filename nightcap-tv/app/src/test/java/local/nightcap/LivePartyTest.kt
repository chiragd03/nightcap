package local.nightcap

import local.nightcap.LiveParty.Link
import local.nightcap.LiveParty.Title
import local.nightcap.LiveParty.Tone
import local.nightcap.LiveParty.Word
import local.nightcap.LiveSync.Moment
import local.nightcap.LiveSync.Seg
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LivePartyTest {
    private fun link(n: Int, long: Int = 0) = Link("https://cdn$n.example/live/${"x".repeat(long)}/index.m3u8", true, null)
    private fun title(links: List<Link>, link: Int = 0, logo: String? = "https://logos.example/nova.png") =
        Title("ev1", "LDLC ASVEL vs Milan", "EuroLeague  ·  Nova Sports", logo, "NS", 210, "ch7", links, link)

    @Test fun aTitleGoesOutAndComesBackTheSame() {
        val recipe = Link("https://home.example/s/abc", true, JSONObject().put("k", "v").toString())
        val t = title(listOf(link(1), recipe, link(3)), link = 1)
        val back = LiveParty.parse(JSONObject(t.toJson().toString()))
        assertEquals(t, back)
        assertEquals(recipe, back!!.playing)
        assertTrue(LiveParty.isLive(t.toJson()))
        assertFalse(LiveParty.isLive(JSONObject().put("kind", "vod")))
    }

    @Test fun aTitleThatMakesNoSenseIsNone() {
        assertNull(LiveParty.parse(JSONObject().put("kind", "vod").put("id", "x")))
        // (The link it plays isn't among its links.)
        assertNull(LiveParty.parse(JSONObject(title(listOf(link(1))).toJson().put("link", 3).toString())))
        assertNull(LiveParty.parse(JSONObject(title(listOf(link(1))).toJson().put("id", "").toString())))
        // (No logo, no mono: the short name is "TV"; no source: the card's own.)
        val bare = JSONObject().put("kind", "live").put("id", "c1").put("name", "News").put("link", 0)
            .put("links", org.json.JSONArray().put(JSONObject().put("url", "https://a.example/x.m3u8")))
        val t = LiveParty.parse(bare)!!
        assertNull(t.logo)
        assertEquals("TV", t.mono)
        assertEquals("c1", t.src)
        assertTrue(t.playing.hls)
    }

    @Test fun aSmallTitleIsSentWhole() {
        val t = title(listOf(link(1), link(2)))
        assertEquals(t, LiveParty.fit(t))
    }

    @Test fun tooBigLosesTheLogoFirstThenTheLinksAfterTheOnePlaying() {
        val t = title(listOf(link(1, 700), link(2, 700), link(3, 700), link(4, 700)), link = 1)
        val fitted = LiveParty.fit(t, max = 2_400)!!
        assertNull(fitted.logo)
        assertEquals(t.playing, fitted.playing)
        // (The one before it stays while the ones after go.)
        assertEquals(listOf(t.links[0], t.links[1]), fitted.links)
        assertTrue(LiveParty.bytes(fitted.toJson()) <= 2_400)
        // Only the logo needed to go: every link kept.
        val roomy = LiveParty.fit(t, max = LiveParty.bytes(t.toJson()) - 10)!!
        assertNull(roomy.logo)
        assertEquals(4, roomy.links.size)
    }

    @Test fun thenTheLinksBeforeItAndNoneWhenTheOnePlayingAloneIsTooBig() {
        val t = title(listOf(link(1, 700), link(2, 700), link(3, 700)), link = 2)
        val fitted = LiveParty.fit(t, max = 1_200)!!
        assertEquals(listOf(t.playing), fitted.links)
        assertEquals(0, fitted.link)
        assertNull(LiveParty.fit(title(listOf(link(1, 5_000))), max = 1_200))
        assertNull(LiveParty.fit(title(emptyList())))
    }

    @Test fun theSizeIsCountedHighForSlashes() {
        val o = JSONObject().put("u", "a/b/c")
        assertEquals(o.toString().toByteArray().size + 2, LiveParty.bytes(o))
        // (Android's JSON writes "\/" itself: the same size, not each slash counted twice.)
        val android = object : JSONObject() { override fun toString() = """{"u":"a\/b\/c"}""" }
        assertEquals(LiveParty.bytes(o), LiveParty.bytes(android))
    }

    @Test fun theAnchorIsASegmentAStampOrNothing() {
        assertEquals(Moment.Segment(120, 2_500), LiveParty.anchorOf(2_500, 120))
        assertEquals(Moment.Stamp(1_732_000_000_000), LiveParty.anchorOf(1_732_000_000_000, null))
        assertNull(LiveParty.anchorOf(0, null))
        assertEquals(2_500L to 120L, LiveParty.posOf(Moment.Segment(120, 2_500)))
        assertEquals(1_000L to null, LiveParty.posOf(Moment.Stamp(1_000)))
        assertEquals(0L to null, LiveParty.posOf(null))
        // There and back.
        val m = Moment.Segment(7, 300)
        val (pos, seq) = LiveParty.posOf(m)
        assertEquals(m, LiveParty.anchorOf(pos, seq))
    }

    @Test fun aFreshAnchorIsTheSameTimeline() {
        // A stamp a minute on.
        assertEquals(Moment.Stamp(61_000), LiveParty.refreshed(Moment.Stamp(1_000), 5_000, 65_000, emptyList()))
        // A segment anchor named a minute ago: the segment at its target now, in this window.
        val window = (0 until 6).map { Seg(110L + it, 60_000L + it * 6_000L, 6_000L) }
        val old = Moment.Segment(100, 1_000)   // placed at 60 000 - 60 000 + 1 000 = 1 000
        val fresh = LiveParty.refreshed(old, 0, 62_000, window) as Moment.Segment
        // 1 000 + 62 000 = 63 000 in player time: segment 110, 3 000 in.
        assertEquals(Moment.Segment(110, 3_000), fresh)
        assertEquals(63_000L, LiveSync.place(fresh, window))
        // Can't place it: none.
        assertNull(LiveParty.refreshed(Moment.Segment(1, 0), 0, 1_000, window))
    }

    @Test fun linksAreTriedFromTheOnePlaying() {
        assertEquals(listOf(2, 3, 0, 1), LiveParty.order(4, 2))
        assertEquals(listOf(0), LiveParty.order(1, 0))
    }

    @Test fun seatsSayOneThing() {
        assertEquals("Host · In step" to Tone.OK, LiveParty.seat(true, true, LiveParty.status(Word.IN)))
        assertEquals("In step" to Tone.OK, LiveParty.seat(false, true, LiveParty.status(Word.IN)))
        assertEquals("Away" to Tone.DIM, LiveParty.seat(true, false, LiveParty.status(Word.IN)))
        assertEquals("Tuning in…" to Tone.DIM, LiveParty.seat(false, true, null))
        assertEquals("May be a few seconds off" to Tone.WARN, LiveParty.seat(false, true, LiveParty.status(Word.OFF)))
        assertEquals("Slow internet" to Tone.WARN, LiveParty.seat(false, true, LiveParty.status(Word.SLOW)))
        assertEquals("Can't play here" to Tone.BAD, LiveParty.seat(false, true, LiveParty.status(Word.CANT)))
        assertEquals("Paused" to Tone.DIM, LiveParty.seat(false, true, LiveParty.status(Word.PAUSED)))
        // (A film party's status, or a word this app doesn't know: still tuning in.)
        assertEquals("Tuning in…" to Tone.DIM, LiveParty.seat(false, true, JSONObject().put("ready", true)))
        assertEquals("Tuning in…" to Tone.DIM, LiveParty.seat(false, true, JSONObject().put("live", true).put("word", "dancing")))
        // Small, as statuses must be.
        assertTrue(LiveParty.status(Word.TUNING).toString().length < 40)
    }

    @Test fun aChecksWordComesFromWhatItDid() {
        assertEquals(Word.SLOW, LiveParty.wordFor(LiveSync.Action.Behind(4_000)))
        assertEquals(Word.OFF, LiveParty.wordFor(LiveSync.Action.Ahead(4_000)))
        assertEquals(Word.IN, LiveParty.wordFor(LiveSync.Action.Rate(1.03f)))
        assertEquals(Word.IN, LiveParty.wordFor(LiveSync.Action.Seek(1_000)))
    }

    @Test fun namesAreOneTwoOrTheFirstAndACount() {
        assertEquals("", LiveParty.names(emptyList()))
        assertEquals("Test", LiveParty.names(listOf("Test")))
        assertEquals("Test and Rohan", LiveParty.names(listOf("Test", "Rohan")))
        assertEquals("Test and 2 others", LiveParty.names(listOf("Test", "Rohan", "Leo")))
        assertEquals("Test and 8 others", LiveParty.names(List(9) { if (it == 0) "Test" else "P$it" }))
        assertEquals("Test is watching", LiveParty.watchingLine(listOf("Test")))
        assertEquals("Test and 2 others are watching", LiveParty.watchingLine(listOf("Test", "Rohan", "Leo")))
        assertNotNull(LiveParty.names(listOf(shortName("A very long name indeed, really"))))
    }
}
