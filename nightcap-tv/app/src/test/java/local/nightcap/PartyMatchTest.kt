package local.nightcap

import local.nightcap.PartyMatch.Copy
import local.nightcap.PartyMatch.Source
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Finding the party's file among this TV's own sources, and what a TV says of its files. */
class PartyMatchTest {
    private val code = "482917"
    private val hash = "a".repeat(40)
    private fun src(name: String, size: Long = 4_212_345_678, exact: Boolean = true, ih: String? = null, res: String = "1080p",
                    cached: Boolean? = true, plugin: Boolean = false, service: String? = "service-a", seconds: Long = 0) =
        Source(name, size, exact, ih, res, cached, plugin, seconds = seconds, service = service)

    /** A pick of [files] in order (the first the party's), its torrent and details from the first. */
    private fun pick(vararg files: Source, lengthMs: Long = 0) = PartyMatch.Pick(files.map { PartyMatch.ids(code, it) },
        PartyMatch.torrent(code, files.first()).orEmpty(), files.first().resolution, PartyMatch.rounded(files.first().size), lengthMs)

    @Test fun namesAsEveryServerWritesThem() {
        assertEquals("film 2010 1080p mkv", PartyMatch.normalName("Folder/Film.2010.1080p.mkv"))
        assertEquals(PartyMatch.normalName("Film_2010-1080p.mkv"), PartyMatch.normalName("film.2010.1080P.MKV"))
    }

    @Test fun idsAreKeyedToTheParty() {
        val s = src("Film.2010.1080p.mkv", ih = hash)
        assertEquals(2, PartyMatch.ids(code, s).size)
        assertTrue(PartyMatch.ids(code, s).all { Regex("[0-9a-f]{12}").matches(it) })
        assertNotEquals(PartyMatch.ids(code, s), PartyMatch.ids("111111", s))
        // (A plugin's stream, or one with no file name, has none; a size that isn't exact: no size id.)
        assertTrue(PartyMatch.ids(code, src("Plugin", plugin = true)).isEmpty())
        assertTrue(PartyMatch.ids(code, src("", ih = hash)).isEmpty())
        assertEquals(1, PartyMatch.ids(code, src("Film.mkv", exact = false, ih = hash)).size)
        assertEquals(1, PartyMatch.ids(code, src("Film.mkv")).size)
    }

    @Test fun anySharedIdIsTheSameFile() {
        // The host saw it with its torrent id only; this TV with its exact size too: the torrent+name id matches.
        val p = pick(src("Film.2010.1080p.mkv", exact = false, ih = hash))
        val mine = listOf(src("Other.mkv"), src("film.2010.1080p.MKV", ih = hash.uppercase()))
        assertEquals(1 to Copy.EXACT, PartyMatch.choose(code, mine, p))
    }

    @Test fun thePicksOrderBeatsThisTvsOwn() {
        // This TV lists its 4K first; the party's file is the 1080p, its backup the 4K: the 1080p.
        val k4 = src("Film.2160p.mkv", size = 20_000_000_000, res = "4K")
        val hd = src("Film.1080p.mkv")
        assertEquals(1 to Copy.EXACT, PartyMatch.choose(code, listOf(k4, hd), pick(hd, k4)))
        // (The party's file not here: its backup, a close copy.)
        assertEquals(0 to Copy.CLOSE, PartyMatch.choose(code, listOf(k4), pick(hd, k4)))
    }

    @Test fun readyBeforeNotReady() {
        val p = pick(src("Film.mkv"))
        val mine = listOf(src("Film.mkv", cached = false), src("Film.mkv", cached = true))
        assertEquals(1 to Copy.EXACT, PartyMatch.choose(code, mine, p))
        assertEquals(0 to Copy.NOT_READY, PartyMatch.choose(code, listOf(src("Film.mkv", cached = false)), p))
    }

    @Test fun noSharedIdTheClosestCopy() {
        val p = pick(src("Film.A.mkv", size = 4_200_000_000))
        val mine = listOf(src("Film.B.mkv", size = 4_300_000_000), src("Film.C.mkv", size = 4_250_000_000), src("Film.D.mkv", size = 4_100_000_000, res = "720p"))
        assertEquals(1 to Copy.CLOSE, PartyMatch.choose(code, mine, p))
        assertNull(PartyMatch.choose(code, listOf(src("Film.E.mkv", size = 6_000_000_000)), p))
    }

    @Test fun theSameTorrentUnderAnotherNameAndTheSameYouTubeVideo() {
        val p = pick(src("Film.2010.1080p.mkv", ih = hash))
        // (The torrent alone: maybe another file in it, so a close copy, checked by its length.)
        assertEquals(0 to Copy.CLOSE, PartyMatch.choose(code, listOf(src("Season.Pack.Name", exact = false, ih = hash)), p))
        val yt = pick(src("", plugin = true).copy(youtube = "dQw4w9WgXcQ"))
        assertEquals(0 to Copy.EXACT, PartyMatch.choose(code, listOf(src("x", plugin = true).copy(youtube = "dQw4w9WgXcQ")), yt))
    }

    @Test fun aLengthMoreThanFiveSecondsOffIsADifferentVersion() {
        // (More than 5 s off: another version; the party's own file never is.)
        assertEquals(Copy.DIFFERENT, PartyMatch.afterOpening(Copy.CLOSE, 7_230_000, 7_200_000))
        assertEquals(Copy.CLOSE, PartyMatch.afterOpening(Copy.CLOSE, 7_204_000, 7_200_000))
        assertEquals(Copy.EXACT, PartyMatch.afterOpening(Copy.EXACT, 7_440_000, 7_200_000))
        assertEquals(Copy.CLOSE, PartyMatch.afterOpening(Copy.CLOSE, 0, 7_200_000))
    }

    @Test fun theNamedFileBeatsAnotherFileOfTheSameTorrent() {
        val p = pick(src("Film.Theatrical.mkv", ih = hash))
        val mine = listOf(src("Film.Extended.mkv", ih = hash), src("Film.Theatrical.mkv", ih = hash))
        assertEquals(1 to Copy.EXACT, PartyMatch.choose(code, mine, p))
    }

    @Test fun aReadyCloseCopyBeatsTheSameFileNotDownloaded() {
        val p = pick(src("Film.A.mkv", size = 4_000_000_000))
        val mine = listOf(src("Film.A.mkv", size = 4_000_000_000, cached = false), src("Film.B.mkv", size = 4_040_000_000))
        assertEquals(1 to Copy.CLOSE, PartyMatch.choose(code, mine, p))
    }

    @Test fun readinessAndHowAFileIsSaid() {
        assertEquals(2, PartyMatch.readiness(src("a")))
        assertEquals(1, PartyMatch.readiness(src("a", service = null)))
        assertEquals(1, PartyMatch.readiness(src("a", cached = null)))
        assertEquals(0, PartyMatch.readiness(src("a", cached = false)))
        val f = PartyMatch.infoOf(code, src("Film.mkv", ih = hash, seconds = 7_740).copy(languages = listOf("EN", "und", "hi")))!!
        assertEquals(f, PartyMatch.fileOf(f.text()))
        assertEquals(listOf("en", "hi"), f.languages)
        assertNull(PartyMatch.fileOf("zz|1080p|en|2|"))
        assertNull(PartyMatch.fileOf("${f.ids[0]}|1080p|en|5|"))
        assertNull(PartyMatch.fileOf("${f.ids[0]}|1080p|en|2"))
        assertEquals(0L, PartyMatch.fileOf("${f.ids[0]}|1080p||1|")!!.seconds)
    }

    @Test fun theHostsQualityAfterHowManyHomesHaveIt() {
        // Both homes have a 4K and a 1080p; the host lists the 4K first.
        val k4 = PartyMatch.FileInfo(listOf("aaaaaaaaaaaa"), "4K", listOf("en"), 2, 0)
        val hd = PartyMatch.FileInfo(listOf("bbbbbbbbbbbb"), "1080p", listOf("en"), 2, 0)
        val homes = listOf(PartyMatch.Home("h", true, listOf(k4, hd)), PartyMatch.Home("m", false, listOf(k4, hd)))
        fun first(q: String?) = PartyMatch.version(homes, emptyMap(), null, emptyList(), "en", quality = q)!!.pick.files.first()
        assertEquals(hd.ids, first("1080p"))
        assertEquals(k4.ids, first("best"))
        assertEquals(k4.ids, first(null))
        // (Fewer homes with it: how many homes have a file still comes first.)
        val few = listOf(PartyMatch.Home("h", true, listOf(k4, hd)), PartyMatch.Home("m", false, listOf(k4)))
        assertEquals(k4.ids, PartyMatch.version(few, emptyMap(), null, emptyList(), "en", quality = "1080p")!!.pick.files.first())
    }
}
