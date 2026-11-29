package local.nightcap

import local.nightcap.PartyMatch.Copy
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The watch party's check before it starts: every home's files, the party's file, and each TV's match for it. */
class PartyCheckTest {
    private val code = "482917"
    private val hash = "b".repeat(40)

    private fun answer(vararg s: JSONObject) = JSONObject().put("streams", JSONArray(s.toList()))
    private fun src(url: String, name: String, size: Long = 4_000_000_000, ih: String? = null, res: String = "1080p",
                    service: String? = "service-a") =
        JSONObject().put("url", url).put("filename", name).put("size", size).put("sizeExact", true)
            .put("resolution", res).put("cached", true).apply { ih?.let { put("infoHash", it) }; service?.let { put("service", it) } }

    private fun homeOf(id: String, host: Boolean, json: JSONObject) =
        PartyMatch.Home(id, host, if (host) PartyCheck.files(code, json).map { it.first } else PartyCheck.copiesOf(PartyCheck.copies(code, json)))

    /** The party's file as the host's TV would pick it (the host the home marked so), as its command carries it. */
    private fun pickOf(hostJson: JSONObject, vararg homes: PartyMatch.Home, language: String? = null, hostsOwn: Boolean = false): PartyMatch.Pick {
        val local = PartyCheck.files(code, hostJson).flatMap { (f, l) -> f.ids.map { it to l } }.toMap()
        return PartyCheck.pickOf(PartyCheck.pickJson(PartyMatch.version(homes.toList(), local, language, emptyList(), "en", hostsOwn)!!.pick))!!
    }

    @Test fun filesSayNoNameOrLinkAndLeaveOutWhatCantPlay() {
        val a = PartyCheck.copies(code, answer(src("", "NoLink.mkv"), src("https://a/1", "Film.2010.1080p.mkv", ih = hash).put("seconds", 7_740),
            src("https://a/2", "Show.S01E05.mkv").put("otherEpisode", "S1 E5")))
        assertEquals(1, a.length())
        val text = a.toString()
        assertEquals(false, text.contains("Film") || text.contains("https") || text.contains(hash))
        assertEquals(7_740L, PartyMatch.fileOf(a.getString(0))!!.seconds)
    }

    @Test fun theSameFileThroughTwoServicesIsSaidOnce() {
        val a = PartyCheck.copies(code, answer(src("https://a/1", "Film.mkv", ih = hash).put("cached", false),
            src("https://a/2", "Film.mkv", ih = hash, service = "service-b")))
        assertEquals(1, a.length())
        assertEquals(2, PartyMatch.fileOf(a.getString(0))!!.ready)
    }

    @Test fun filesStayUnderTheirSize() {
        val many = (1..200).map { src("https://a/$it", "Film.$it.mkv", ih = "%040x".format(it)).put("seconds", 7_740).put("fileAudio", JSONArray(listOf("en", "hi", "ta"))) }
        val a = PartyCheck.copies(code, answer(*many.toTypedArray()))
        assertEquals(true, a.length() in 40..200)
        assertEquals(true, a.toString().length <= PartyCheck.MAX_BYTES)
        // (With the title around it, within the relay's limit.)
        assertEquals(true, JSONObject().put("title", "tt0000000:10:100").put("list", a).toString().length <= 3584)
    }

    @Test fun everyonePlaysTheFileTheyAllHave() {
        // The host and Leo both have the 1080p file; Leo lists a 4K first that the host hasn't: the 1080p, for both.
        val host = answer(src("https://h/1", "Film.2010.1080p.mkv", ih = hash).put("seconds", 7_740))
        val leo = answer(src("https://l/4k", "Film.2010.2160p.mkv", size = 20_000_000_000, res = "4K").put("seconds", 7_742),
            src("https://l/1", "Film.2010.1080p.mkv", ih = hash).put("seconds", 7_740))
        val pick = pickOf(host, homeOf("h", true, host), homeOf("l", false, leo))
        assertEquals(PartyCheck.Found("https://l/1", Copy.EXACT, 2, "1080p", 4_000_000_000), PartyCheck.member(code, leo, pick))
        assertEquals("https://h/1", PartyCheck.member(code, host, pick).link)
    }

    @Test fun theFileMostHomesHaveWinsOverTheHostsFirst() {
        // The host lists A first, then B; two others have only B: B, the host's second.
        val a = src("https://h/a", "Film.A.mkv")
        val b = { url: String -> src(url, "Film.B.mkv", size = 5_000_000_000) }
        val host = answer(a, b("https://h/b"))
        val pick = pickOf(host, homeOf("h", true, host), homeOf("x", false, answer(b("https://x/b"))), homeOf("y", false, answer(b("https://y/b"))))
        assertEquals("https://h/b", PartyCheck.member(code, host, pick).link)
        assertEquals(Copy.EXACT, PartyCheck.member(code, answer(b("https://x/b")), pick).copy)
        // "Match my TV": the host's own first file.
        val own = pickOf(host, homeOf("h", true, host), homeOf("x", false, answer(b("https://x/b"))), hostsOwn = true)
        assertEquals("https://h/a", PartyCheck.member(code, host, own).link)
    }

    @Test fun aReliableFileBeatsAFreeSitesOne() {
        // Both homes have both files; the first is on a free site (no service) at both: the one a service has ready.
        val free = { url: String -> src(url, "Film.Free.mkv", service = null) }
        val deb = { url: String -> src(url, "Film.Ready.mkv", size = 3_000_000_000) }
        val host = answer(free("https://h/f"), deb("https://h/d"))
        val pick = pickOf(host, homeOf("h", true, host), homeOf("m", false, answer(free("https://m/f"), deb("https://m/d"))))
        assertEquals("https://h/d", PartyCheck.member(code, host, pick).link)
    }

    @Test fun theHomesOwnRankingsBreakATie() {
        // Both homes have A and B; the host lists A first, the two others B first: B.
        val a = { url: String -> src(url, "Film.A.mkv") }
        val b = { url: String -> src(url, "Film.B.mkv", size = 5_000_000_000) }
        val host = answer(a("https://h/a"), b("https://h/b"))
        val pick = pickOf(host, homeOf("h", true, host), homeOf("x", false, answer(b("https://x/b"), a("https://x/a"))),
            homeOf("y", false, answer(b("https://y/b"), a("https://y/a"))))
        assertEquals("https://h/b", PartyCheck.member(code, host, pick).link)
    }

    @Test fun aFailedFileGoesToTheSameBackupEverywhere() {
        // The party's file and a backup of the same torrent: a TV that can't use the first takes the backup.
        val one = { url: String -> src(url, "Film.One.mkv", ih = hash).put("seconds", 7_740) }
        val two = { url: String -> src(url, "Film.Two.mkv", size = 3_000_000_000, ih = hash).put("seconds", 7_741) }
        val host = answer(one("https://h/1"), two("https://h/2"))
        val pick = pickOf(host, homeOf("h", true, host), homeOf("m", false, answer(one("https://m/1"), two("https://m/2"))))
        assertEquals(2, pick.files.size)
        assertEquals(PartyCheck.Found("https://m/2", Copy.CLOSE, 1, "1080p", 3_000_000_000),
            PartyCheck.member(code, answer(two("https://m/2")), pick))
    }

    @Test fun nobodySharingAFileTheHostsCutMostHomesHave() {
        val cut = { url: String, s: Long -> src(url, "Film.${url.last()}.mkv", size = 5_000_000_000 + s).put("seconds", s) }
        val host = answer(cut("https://h/1", 7_740))
        val a = answer(cut("https://a/2", 7_745))
        val b = answer(cut("https://b/3", 9_000))
        val pick = pickOf(host, homeOf("h", true, host), homeOf("a", false, a), homeOf("b", false, b))
        // The host's file first (it keeps the party's time); the other home of its cut a close copy.
        assertEquals(Copy.EXACT, PartyCheck.member(code, host, pick).copy)
        assertEquals(Copy.CLOSE, PartyCheck.member(code, a, pick).copy)
        // Another cut: it keeps time, maybe a little off.
        assertEquals(Copy.OTHER, PartyCheck.member(code, b, pick).copy)
        // Two members share a cut the host hasn't: still the host's, which keeps the party's time.
        val b2 = answer(cut("https://c/4", 9_001))
        val p2 = pickOf(host, homeOf("h", true, host), homeOf("b", false, b), homeOf("c", false, b2))
        assertEquals(Copy.EXACT, PartyCheck.member(code, host, p2).copy)
    }

    @Test fun everyoneHearsTheSameLanguage() {
        // Two homes have Hindi, one English only: Hindi; the English-only home has no file in it.
        val hi = { url: String -> src(url, "Film.$url.mkv", ih = hash).put("fileAudio", JSONArray(listOf("hi"))).put("seconds", 7_740) }
        val en = answer(src("https://e/1", "Film.E.mkv", ih = hash).put("fileAudio", JSONArray(listOf("en"))).put("seconds", 7_740))
        val pick = pickOf(en, homeOf("h", true, en), homeOf("a", false, answer(hi("https://a/1"))), homeOf("b", false, answer(hi("https://b/1"))))
        assertEquals("hi", pick.language)
        assertEquals(Copy.LANGUAGE, PartyCheck.member(code, en, pick).copy)
        // The host picks English: the Hindi homes don't have it.
        val english = pickOf(en, homeOf("h", true, en), homeOf("a", false, answer(hi("https://a/1"))), language = "en")
        assertEquals("en", english.language)
        assertEquals(Copy.EXACT, PartyCheck.member(code, en, english).copy)
    }

    @Test fun anUndeterminedLanguageTagSaysNothing() {
        val und = answer(src("https://h/1", "Film.A.mkv", ih = hash).put("fileAudio", JSONArray(listOf("und"))).put("seconds", 7_740))
        val en = answer(src("https://e/1", "Film.A.mkv", ih = hash).put("fileAudio", JSONArray(listOf("en"))).put("seconds", 7_740))
        val pick = pickOf(und, homeOf("h", true, und), homeOf("e", false, en))
        assertEquals("en", pick.language)
        assertEquals(Copy.EXACT, PartyCheck.member(code, und, pick).copy)
    }

    @Test fun nothingToCompareByIsUnsure() {
        val pick = PartyCheck.pickOf(PartyCheck.pickJson(PartyMatch.Pick(emptyList(), "", "", 0, 0)))!!
        assertEquals(Copy.UNSURE, PartyCheck.member(code, answer(src("https://m/1", "Film.mkv")), pick).copy)
    }

    @Test fun nobodyAtAllAndNotReady() {
        assertEquals(Copy.NONE, PartyCheck.member(code, answer(), PartyMatch.Pick(listOf(listOf("x")), "", "", 0, 0)).copy)
        val host = answer(src("https://h/1", "Film.A.mkv"))
        val pick = pickOf(host, homeOf("h", true, host))
        // The party's very file, not downloaded here yet: said so, and left to the player's own order.
        val later = PartyCheck.member(code, answer(src("https://m/2", "Film.A.mkv").put("cached", false)), pick)
        assertEquals(Copy.NOT_READY, later.copy)
        assertNull(later.link)
    }
}
