package local.nightcap

import local.nightcap.LiveSync.Moment
import local.nightcap.PartyAnswers.Lookup
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The party's shared rules as this TV works them out, written to nightcap-party/golden/party-tv.json for
 * the web app to check it gets exactly the same: each case is its input and this TV's answer. Run it again
 * after changing any of these rules (./gradlew testDebugUnitTest --tests local.nightcap.PartyGoldenTest)
 * and commit the file with the change.
 */
class PartyGoldenTest {
    private val code = "482917"
    private val ih = "0123456789abcdef0123456789abcdef01234567"

    // ---------- Inputs as JSON, read back the way the web will ----------

    private fun source(o: JSONObject) = PartyMatch.Source(
        o.optString("filename"), o.optLong("size"), o.optBoolean("sizeExact"), o.opt("infoHash") as? String,
        o.optString("resolution"), if (o.has("cached") && !o.isNull("cached")) o.getBoolean("cached") else null,
        o.optBoolean("plugin"), o.opt("youtube") as? String, o.optLong("seconds"),
        o.optJSONArray("languages")?.let { a -> (0 until a.length()).map { a.getString(it) } }.orEmpty(),
        o.opt("service") as? String, o.opt("kind") as? String)

    private fun src(filename: String, size: Long = 4_212_345_678, sizeExact: Boolean = true, infoHash: String? = null,
                    resolution: String = "1080p", cached: Boolean? = true, plugin: Boolean = false, youtube: String? = null,
                    seconds: Long = 0, languages: List<String> = emptyList(), service: String? = "service-a"): JSONObject =
        JSONObject().put("filename", filename).put("size", size).put("sizeExact", sizeExact).put("infoHash", infoHash ?: JSONObject.NULL)
            .put("resolution", resolution).put("cached", cached ?: JSONObject.NULL).put("plugin", plugin)
            .put("youtube", youtube ?: JSONObject.NULL).put("seconds", seconds).put("languages", JSONArray(languages))
            .put("service", service ?: JSONObject.NULL).put("kind", JSONObject.NULL)

    /** A source as a play answer's stream says it (what PartyCheck reads). */
    private fun stream(o: JSONObject, url: String, extra: JSONObject.() -> Unit = {}): JSONObject {
        val s = JSONObject().put("url", url).put("filename", o.getString("filename")).put("size", o.getLong("size"))
            .put("sizeExact", o.getBoolean("sizeExact")).put("resolution", o.getString("resolution")).put("seconds", o.getLong("seconds"))
            .put("plugin", o.getBoolean("plugin")).put("languages", o.getJSONArray("languages"))
        if (!o.isNull("infoHash")) s.put("infoHash", o.getString("infoHash"))
        if (!o.isNull("cached")) s.put("cached", o.getBoolean("cached"))
        if (!o.isNull("youtube")) s.put("youtube", o.getString("youtube"))
        if (!o.isNull("service")) s.put("service", o.getString("service"))
        return s.apply(extra)
    }

    private fun strings(l: List<String>) = JSONArray(l)
    private fun case(input: JSONObject, output: Any?) = JSONObject().put("in", input).put("out", output ?: JSONObject.NULL)
    private fun rate(r: Float) = Math.round(r * 1000) / 1000.0

    // ---------- The rules ----------

    private fun normalNames() = JSONArray().apply {
        for (n in listOf("Folder/Film.2010.1080p.mkv", "C:\\Films\\Film_2010-1080p.MKV", "film.2010.1080P.mkv", "  Film . 2010  ",
            "a/b/c/", "", "   ", "Ünïcödé Fïlm.mkv", "İSTANBUL.mkv", "Film\u00a0Name.mkv", "\u2003Film\u2003", "Film\tName\n2010.mkv",
            "Film--__..Name", "日本語の映画.mkv", "Film.2010.(Extended).[1080p].mkv"))
            put(case(JSONObject().put("name", n), PartyMatch.normalName(n)))
    }

    private val sources = listOf(
        src("Film.2010.1080p.mkv", infoHash = ih),
        src("Film.2010.1080p.mkv", infoHash = ih.uppercase()),
        src("Film.2010.1080p.mkv", infoHash = "xyz"),
        src("Film.2010.1080p.mkv", sizeExact = false, infoHash = ih),
        src("Film.2010.1080p.mkv", size = 0),
        src("", infoHash = ih),
        src(""),
        src("Plugin stream", plugin = true),
        src("Plugin stream", plugin = true, seconds = 7200),
        src("", youtube = "dQw4w9WgXcQ"),
        src("Folder/Film 2010 1080p.MKV", seconds = 7201, languages = listOf("hi", "en", "und")),
        src("Film.2160p.mkv", size = 18_000_000_000, resolution = "4K", cached = false),
        src("Film.2010.1080p.mkv", sizeExact = false),
        src("Film.2010.1080p.mkv", sizeExact = false, seconds = 6000, service = null),
        src("Film.2010.1080p.mkv", cached = null, service = null),
    )

    /** Each source's ids, torrent-only id, readiness, and how it's said to the room. */
    private fun ids() = JSONArray().apply {
        for (s in sources) for (c in listOf(code, "111111")) {
            val x = source(s)
            put(case(JSONObject().put("partyCode", c).put("source", s), JSONObject().put("ids", strings(PartyMatch.ids(c, x)))
                .put("torrent", PartyMatch.torrent(c, x) ?: JSONObject.NULL).put("readiness", PartyMatch.readiness(x))
                .put("text", PartyMatch.infoOf(c, x)?.text() ?: JSONObject.NULL)))
        }
    }

    private fun roundeds() = JSONArray().apply {
        for (n in listOf(-5L, 0L, 1L, 199L, 200L, 201L, 399L, 400L, 401L, 123_456_789L, 4_212_345_678L, 18_000_000_001L, Long.MAX_VALUE / 2))
            put(case(JSONObject().put("size", n), PartyMatch.rounded(n)))
    }

    /** A TV's files as said to the room, from a play answer (PartyCheck.copies). */
    private fun copies() = JSONArray().apply {
        val answers = listOf(
            listOf(stream(src("Film.2010.1080p.mkv", infoHash = ih, seconds = 7200, languages = listOf("en")), "https://a/1"),
                stream(src("Film.2010.1080p.mkv", infoHash = ih, cached = false, service = "service-b"), "https://a/2"),
                stream(src("Film.2160p.mkv", size = 18_000_000_000, resolution = "4K", service = null), "https://a/3"),
                stream(src("Plugin", plugin = true), "https://a/4"),
                stream(src("Other.mkv"), "https://a/5") { put("otherEpisode", "S1 E2") },
                stream(src("Dead.mkv"), "https://a/6") { put("dead", true) },
                stream(src("NoLink.mkv"), "")),
            (1..150).map { stream(src("Film.$it.mkv", infoHash = "%040x".format(it), seconds = 7200, languages = listOf("en", "hi")), "https://b/$it") },
            listOf(),
        )
        for (a in answers) {
            val json = JSONObject().put("streams", JSONArray(a))
            put(case(JSONObject().put("partyCode", code).put("answer", json), PartyCheck.copies(code, json)))
        }
    }

    /** A file as a TV said it, read back (anything odd: null). */
    private fun fileOfs() = JSONArray().apply {
        val id = PartyMatch.ids(code, source(src("Film.mkv")))[0]
        for (t in listOf("$id|1080p|en,hi|2|7200", "$id.$id|4K||0|", "$id|1080p|EN, und ,hi|1|", "$id|1080p|en|3|", "$id|1080p|en|2",
            "zz|1080p|en|2|", "|1080p|en|2|", "$id|1080p|en|2|-5", "$id|1080p|en|2|x", "$id.$id.$id.$id|1080p|en|2|"))
            put(case(JSONObject().put("text", t), PartyMatch.fileOf(t)?.let {
                JSONObject().put("ids", strings(it.ids)).put("quality", it.quality).put("languages", strings(it.languages))
                    .put("ready", it.ready).put("seconds", it.seconds)
            }))
    }

    /** The host's pick from every home's files (the host's own details as it knows them). */
    private fun versions() = JSONArray().apply {
        val one = src("Film.2010.1080p.mkv", infoHash = ih, seconds = 7200, languages = listOf("en"))
        val oneAgain = src("film.2010.1080p.MKV", seconds = 7201, languages = listOf("en"))
        val k4 = src("Film.2010.2160p.mkv", size = 18_000_000_000, resolution = "4K", seconds = 7202, languages = listOf("en"))
        val k4Free = src("Film.2010.2160p.mkv", size = 18_000_000_000, resolution = "4K", seconds = 7202, languages = listOf("en"), service = null)
        val other = src("Film.Extended.mkv", sizeExact = false, infoHash = ih, seconds = 8000, languages = listOf("en"))
        val hindi = src("Film.2010.Hindi.1080p.mkv", size = 3_900_000_000, seconds = 7200, languages = listOf("hi"))
        val unsaid = src("Film.2010.720p.mkv", size = 1_400_000_000, resolution = "720p", seconds = 7199)
        val notReady = src("Film.2010.1080p.mkv", infoHash = ih, cached = false, languages = listOf("en"))
        val lone = src("Film.Lone.mkv", size = 2_000_000_000, seconds = 7203, languages = listOf("en"))
        val lone2 = src("Film.Lone2.mkv", size = 2_100_000_000, seconds = 7204, languages = listOf("en"))
        fun answer(vararg s: JSONObject) = JSONObject().put("streams", JSONArray(s.mapIndexed { i, x -> stream(x, "https://x/$i") }))
        val rooms = listOf(
            listOf(answer(one), answer(k4, oneAgain), answer(hindi)),
            listOf(answer(k4, one), answer(one), answer(one, k4)),
            listOf(answer(k4Free, one), answer(k4Free, one)),
            listOf(answer(hindi), answer(one), answer(oneAgain)),
            listOf(answer(other), answer(one)),
            listOf(answer(unsaid), answer(unsaid), answer(one)),
            listOf(answer(notReady, unsaid), answer(notReady), answer(hindi)),
            listOf(answer(lone), answer(lone2), answer(other)),
            listOf(answer(one, other), answer(one, other)),
            listOf(answer(), answer()),
        )
        for (homes in rooms) for ((language, wanted, original, hostsOwn) in listOf(
            Quad(null, listOf<String>(), "en", false), Quad("hi", listOf("hi"), "en", false),
            Quad(null, listOf("hi"), "hi", false), Quad(null, listOf(), null, true))) {
            // (Home 0 is the host: its own files in full, with their details; the others as they said them.)
            val own = PartyCheck.files(code, homes[0])
            val local = own.flatMap { (f, l) -> f.ids.map { it to l } }.toMap()
            val said = homes.map { PartyCheck.copies(code, it) }
            val parsed = said.mapIndexed { i, a -> PartyMatch.Home("h$i", i == 0, if (i == 0) own.map { it.first } else PartyCheck.copiesOf(a)) }
            val v = PartyMatch.version(parsed, local, language, wanted, original, hostsOwn)
            put(case(JSONObject().put("partyCode", code).put("hostAnswer", homes[0]).put("homes", JSONArray(said))
                .put("language", language ?: JSONObject.NULL).put("wanted", strings(wanted)).put("original", original ?: JSONObject.NULL)
                .put("hostsOwn", hostsOwn),
                v?.let { JSONObject().put("pick", PartyCheck.pickJson(it.pick)).put("homes", it.homes).put("languages", JSONObject(it.languages)) }))
        }
    }

    private data class Quad(val language: String?, val wanted: List<String>, val original: String?, val hostsOwn: Boolean)

    private fun pickOf(vararg files: JSONObject, lengthMs: Long = 0, language: String = "", original: String = "") =
        PartyMatch.Pick(files.map { PartyMatch.ids(code, source(it)) }, PartyMatch.torrent(code, source(files.first())).orEmpty(),
            files.first().getString("resolution"), PartyMatch.rounded(files.first().getLong("size")), lengthMs, language, original)

    private fun members() = JSONArray().apply {
        val one = src("Film.2010.1080p.mkv", infoHash = ih, seconds = 7200, languages = listOf("en"))
        val k4 = src("Film.2160p.mkv", size = 18_000_000_000, resolution = "4K")
        val picks = listOf(
            pickOf(one, lengthMs = 7_200_000, language = "en"),
            pickOf(one, k4, lengthMs = 7_200_000, language = "en"),
            pickOf(k4, one, lengthMs = 7_200_000),
            pickOf(one, lengthMs = 7_200_000, language = "hi", original = "en"),
            PartyMatch.Pick(emptyList(), "", "", 0, 0),
            PartyMatch.Pick(emptyList(), "", "1080p", PartyMatch.rounded(4_212_345_678), 0),
            PartyMatch.Pick(emptyList(), "", "", 0, 7_200_000),
        )
        val answers = listOf(
            listOf(stream(src("Film.2010.1080p.mkv", infoHash = ih, languages = listOf("en")), "https://a/1")),
            listOf(stream(src("Film.2160p.mkv", size = 18_000_000_000, resolution = "4K"), "https://a/0"),
                stream(src("film.2010.1080p.MKV", infoHash = ih.uppercase()), "https://a/2")),
            listOf(stream(src("Film.2010.1080p.mkv", infoHash = ih, cached = false), "https://a/1")),
            listOf(stream(src("Film.2010.1080p.mkv", infoHash = ih), "https://a/1") { put("otherEpisode", "S1 E2") },
                stream(src("Film.2010.1080p.mkv", infoHash = ih), "https://a/2") { put("dead", true) }),
            listOf(stream(src("Close.1080p.mkv", size = 4_230_000_000, sizeExact = false), "https://a/1"),
                stream(src("Far.1080p.mkv", size = 5_000_000_000), "https://a/2")),
            listOf(stream(src("Runs.mkv", size = 1_000_000_000, resolution = "720p", seconds = 7203), "https://a/1")),
            listOf(stream(src("Pack.Name", sizeExact = false, infoHash = ih, seconds = 9000), "https://a/1"),
                stream(src("Pack.Other", sizeExact = false, infoHash = ih), "https://a/2")),
            listOf(stream(src("Hindi.mkv", languages = listOf("hi")), "https://a/1")),
            listOf(stream(src("Plugin", plugin = true), "https://a/1"), stream(src("", youtube = "dQw4w9WgXcQ"), "")),
            listOf(),
        )
        for (p in picks) for (a in answers) {
            val json = JSONObject().put("streams", JSONArray(a))
            val f = PartyCheck.member(code, json, PartyCheck.pickOf(PartyCheck.pickJson(p))!!)
            put(case(JSONObject().put("partyCode", code).put("answer", json).put("pick", PartyCheck.pickJson(p)),
                JSONObject().put("link", f.link ?: JSONObject.NULL).put("copy", f.copy.word).put("sources", f.sources)
                    .put("quality", f.quality).put("size", f.size)))
        }
    }

    /** The word for the file a TV is playing, against the party's pick (PartyMatch.copyFor, then afterOpening
     *  with the file's own length once it has opened). */
    private fun copyFors() = JSONArray().apply {
        val one = src("Film.2010.1080p.mkv", infoHash = ih, seconds = 7200, languages = listOf("hi"))
        val k4 = src("Film.2160p.mkv", size = 18_000_000_000, resolution = "4K", languages = listOf("hi"))
        val picks = listOf(
            pickOf(one, k4, lengthMs = 7_200_000, language = "hi", original = "en"),
            pickOf(one, lengthMs = 7_200_000, language = "", original = "en"),
            PartyMatch.Pick(emptyList(), "", "", 0, 0),
        )
        val played = listOf(one, k4,
            src("Film.2010.1080p.mkv", infoHash = ih, seconds = 7200, languages = listOf("en")),
            src("Other.English.mkv", size = 2_000_000_000, languages = listOf("en")),
            src("Other.Unsaid.mkv", size = 2_000_000_000),
            src("Other.Hindi.mkv", size = 2_000_000_000, languages = listOf("hi")),
            src("Same.Length.mkv", size = 2_000_000_000, seconds = 7203, languages = listOf("hi")),
            src("Pack.Name", sizeExact = false, infoHash = ih, languages = listOf("hi")))
        for (p in picks) for (x in played) for (opened in listOf(0L, 7_201_000L, 7_400_000L)) {
            val copy = PartyMatch.afterOpening(PartyMatch.copyFor(code, source(x), p), opened, p.lengthMs)
            put(case(JSONObject().put("partyCode", code).put("pick", PartyCheck.pickJson(p)).put("source", x).put("openedLengthMs", opened),
                copy.word))
        }
    }

    private fun lookups(): List<Pair<String, Lookup>> = listOf("found" to Lookup.Found("ab".repeat(16)), "notFound" to Lookup.NotFound,
        "tooMany" to Lookup.TooMany, "busy" to Lookup.Busy, "failed" to Lookup.Failed, "noAnswer" to Lookup.NoAnswer)

    private fun lookupJson(l: Lookup) = when (l) {
        is Lookup.Found -> JSONObject().put("kind", "found").put("roomId", l.roomId)
        else -> JSONObject().put("kind", lookups().first { it.second == l }.first)
    }

    private fun decides() = JSONArray().apply {
        val all = lookups().map { it.second }
        val combos = mutableListOf<Pair<List<Pair<Int, Lookup>>, Int>>(emptyList<Pair<Int, Lookup>>() to 0, emptyList<Pair<Int, Lookup>>() to 2)
        for (a in all) { combos += listOf(0 to a) to 1; combos += listOf(0 to a) to 2 }
        for (a in all) for (b in all) combos += listOf(1 to a, 0 to b) to 2
        combos += listOf(2 to Lookup.NotFound, 0 to Lookup.Found("cd".repeat(16)), 1 to Lookup.Found("ef".repeat(16))) to 3
        for ((arrived, total) in combos) {
            val d = PartyAnswers.decide(arrived, total)
            put(case(JSONObject().put("arrived", JSONArray(arrived.map { (i, l) -> JSONObject().put("index", i).put("answer", lookupJson(l)) }))
                .put("total", total), when (d) {
                is PartyAnswers.Decision.Join -> JSONObject().put("kind", "join").put("index", d.index).put("roomId", d.roomId)
                PartyAnswers.Decision.Wait -> JSONObject().put("kind", "wait")
                is PartyAnswers.Decision.Fail -> JSONObject().put("kind", "fail").put("problem", d.problem?.name ?: JSONObject.NULL)
            }))
        }
    }

    private fun partySync() = JSONObject().apply {
        put("target", JSONArray().apply {
            for ((playing, pos, at, now, delay, nudge, length) in listOf(
                S7(true, 10_000L, 1_000L, 4_000L, 0L, 0L, 0L), S7(false, 10_000L, 1_000L, 4_000L, 0L, 0L, 0L),
                S7(true, 0L, 5_000L, 1_000L, 0L, 0L, 0L), S7(true, 10_000L, 0L, 2_000L, 15_000L, 0L, 0L),
                S7(true, 10_000L, 0L, 2_000L, 0L, 500L, 0L), S7(true, 7_190_000L, 0L, 60_000L, 0L, 0L, 7_200_000L)))
                put(case(JSONObject().put("playing", playing).put("pos", pos).put("at", at).put("now", now).put("delayMs", delay)
                    .put("nudgeMs", nudge).put("length", length), PartySync.target(playing, pos, at, now, delay, nudge, length)))
        })
        put("underCap", JSONArray().apply {
            val now = 1_000_000L
            for (h in listOf(listOf(), listOf(now - 1), listOf(now - 1, now - 2), listOf(now - PartySync.CAP_WINDOW_MS, now - 1),
                listOf(now - PartySync.CAP_WINDOW_MS + 1, now - 1)))
                put(case(JSONObject().put("happened", JSONArray(h)).put("now", now), PartySync.underCap(h, now)))
        })
        put("stallOver", JSONArray().apply {
            for ((moving, hostAt, partyAt, waited, maxWait) in listOf(
                S5(false, 0L, 10_000L, 0L, 20_000L), S5(true, 9_499L, 10_000L, 0L, 20_000L), S5(true, 9_500L, 10_000L, 0L, 20_000L),
                S5(false, 0L, 10_000L, 20_000L, 20_000L), S5(true, 12_000L, 10_000L, 1L, 20_000L)))
                put(case(JSONObject().put("moving", moving).put("hostAt", hostAt).put("partyAt", partyAt).put("waitedMs", waited)
                    .put("maxWaitMs", maxWait), PartySync.stallOver(moving, hostAt, partyAt, waited, maxWait)))
        })
        put("stallResumeAt", JSONArray().apply {
            for ((h, p) in listOf(5L to 9L, 9L to 5L, 7L to 7L))
                put(case(JSONObject().put("hostAt", h).put("partyAt", p), PartySync.stallResumeAt(h, p)))
        })
        put("decide", JSONArray().apply {
            val gapsList = listOf(listOf(), listOf(4_000L), listOf(0L, 0L), listOf(499L, -499L), listOf(500L, 500L), listOf(1_000L, 3_000L),
                listOf(3_000L, 3_001L), listOf(3_001L, 3_001L), listOf(-1_000L, -2_000L), listOf(-3_000L, -3_000L), listOf(-3_001L, -3_001L),
                listOf(-9_000L, -10_000L), listOf(600L, -600L), listOf(9_000L, 0L, 20_000L, 20_000L),
                listOf(-429L, -470L, -423L), listOf(300L, 450L, 250L), listOf(-429L, -150L, -423L), listOf(-199L, -300L, -300L),
                listOf(-200L, -200L, -200L))
            for (gaps in gapsList) for (shouldPlay in listOf(true, false)) for (isPlaying in listOf(true, false))
                for (settling in listOf(false, true)) for (ownPace in listOf(false, true)) for (behind in listOf(3_000L, 8_000L)) {
                    val a = PartySync.decide(shouldPlay, isPlaying, gaps, settling, ownPace, behind)
                    put(case(JSONObject().put("shouldPlay", shouldPlay).put("isPlaying", isPlaying).put("gaps", JSONArray(gaps))
                        .put("settling", settling).put("ownPace", ownPace).put("behindMs", behind), when (a) {
                        PartySync.Action.Nothing -> JSONObject().put("kind", "nothing")
                        is PartySync.Action.Rate -> JSONObject().put("kind", "rate").put("rate", rate(a.rate))
                        is PartySync.Action.Jump -> JSONObject().put("kind", "jump").put("by", a.by)
                        is PartySync.Action.Behind -> JSONObject().put("kind", "behind").put("byMs", a.byMs)
                        PartySync.Action.Pause -> JSONObject().put("kind", "pause")
                        PartySync.Action.Play -> JSONObject().put("kind", "play")
                    }))
                }
        })
    }

    private data class S7(val playing: Boolean, val pos: Long, val at: Long, val now: Long, val delay: Long, val nudge: Long, val length: Long)
    private data class S5(val moving: Boolean, val hostAt: Long, val partyAt: Long, val waited: Long, val maxWait: Long)

    private fun momentJson(m: Moment?): Any = when (m) {
        is Moment.Stamp -> JSONObject().put("stamp", m.ms)
        is Moment.Segment -> JSONObject().put("seq", m.seq).put("ms", m.ms)
        null -> JSONObject.NULL
    }

    private fun segsJson(w: List<LiveSync.Seg>) = JSONArray(w.map { JSONObject().put("seq", it.seq).put("startMs", it.startMs).put("durMs", it.durMs) })

    private fun liveSync() = JSONObject().apply {
        val window = (100L..105L).map { LiveSync.Seg(it, (it - 100) * 6_000, 6_000) }
        val odd = listOf(LiveSync.Seg(10, 0, 4_000), LiveSync.Seg(11, 4_000, 6_000), LiveSync.Seg(12, 10_000, 6_000), LiveSync.Seg(13, 16_000, 2_000))
        val zero = listOf(LiveSync.Seg(1, 0, 0), LiveSync.Seg(2, 0, 0))
        val windows = listOf(window, odd, zero, emptyList())
        val moments = listOf(Moment.Segment(102, 1_500), Moment.Segment(100, 0), Moment.Segment(95, 2_000), Moment.Segment(110, 0),
            Moment.Segment(5, 0), Moment.Segment(206, 0), Moment.Segment(-1, 0), Moment.Segment(11, 100), Moment.Stamp(1_700_000_000_000))
        put("place", JSONArray().apply {
            for (w in windows) for (m in moments.filterIsInstance<Moment.Segment>())
                put(case(JSONObject().put("moment", momentJson(m)).put("window", segsJson(w)), LiveSync.place(m, w)))
        })
        put("target", JSONArray().apply {
            for (w in windows) for (m in moments) for (start in listOf(null, 1_699_999_990_000L))
                put(case(JSONObject().put("anchor", momentJson(m)).put("at", 1_000L).put("now", 4_500L)
                    .put("windowStartMs", start ?: JSONObject.NULL).put("window", segsJson(w)), LiveSync.target(m, 1_000L, 4_500L, start, w)))
        })
        put("momentAt", JSONArray().apply {
            for (w in windows) for (pos in listOf(-1L, 0L, 5_999L, 6_000L, 13_000L, 40_000L)) for (start in listOf(null, 1_699_999_990_000L))
                put(case(JSONObject().put("posMs", pos).put("windowStartMs", start ?: JSONObject.NULL).put("window", segsJson(w)),
                    momentJson(LiveSync.momentAt(pos, start, w))))
        })
        put("isReset", JSONArray().apply {
            val pairs = listOf(
                Moment.Stamp(10_000) to Moment.Stamp(70_000), Moment.Stamp(10_000) to Moment.Stamp(75_001), Moment.Stamp(10_000) to Moment.Stamp(64_999),
                Moment.Stamp(10_000) to Moment.Stamp(65_000), Moment.Segment(100, 0) to Moment.Segment(110, 0), Moment.Segment(100, 0) to Moment.Segment(99, 0),
                Moment.Segment(100, 0) to Moment.Segment(112, 0), Moment.Segment(100, 0) to Moment.Segment(111, 0), Moment.Stamp(1) to Moment.Segment(1, 0))
            for ((b, a) in pairs) for (seg in listOf(6_000L, 0L))
                put(case(JSONObject().put("before", momentJson(b)).put("after", momentJson(a)).put("elapsedMs", 60_000L).put("segMs", seg),
                    LiveSync.isReset(b, a, 60_000L, seg)))
        })
        put("decide", JSONArray().apply {
            val gapsList = listOf(listOf(), listOf(5_000L), listOf(0L, 0L), listOf(400L, 600L), listOf(700L, 900L), listOf(-700L, -1_000L),
                listOf(1_001L, 2_000L), listOf(-2_000L, -1_500L), listOf(50_000L, 60_000L), listOf(-60_000L, -50_000L), listOf(2_000L, -2_000L))
            for (gaps in gapsList) for (target in listOf(10_000L, 30_000L, 1_000L)) for (seekable in listOf<LongRange?>(5_000L..20_000L, null, 0L..0L))
                for (speed in listOf(true, false)) for (settling in listOf(false, true)) {
                    val a = LiveSync.decide(gaps, target, seekable, speed, settling)
                    put(case(JSONObject().put("gaps", JSONArray(gaps)).put("target", target)
                        .put("seekable", seekable?.let { JSONObject().put("first", it.first).put("last", it.last) } ?: JSONObject.NULL)
                        .put("speedWorks", speed).put("settling", settling), when (a) {
                        LiveSync.Action.Nothing -> JSONObject().put("kind", "nothing")
                        is LiveSync.Action.Rate -> JSONObject().put("kind", "rate").put("rate", rate(a.rate))
                        is LiveSync.Action.Seek -> JSONObject().put("kind", "seek").put("to", a.to)
                        is LiveSync.Action.Hold -> JSONObject().put("kind", "hold").put("ms", a.ms)
                        is LiveSync.Action.Behind -> JSONObject().put("kind", "behind").put("byMs", a.byMs)
                        is LiveSync.Action.Ahead -> JSONObject().put("kind", "ahead").put("byMs", a.byMs)
                    }))
                }
        })
        put("anchorDue", JSONArray().apply {
            for (last in listOf(null, 0L, 1L, 40_000L)) put(case(JSONObject().put("lastAt", last ?: JSONObject.NULL).put("now", 60_000L),
                LiveSync.anchorDue(last, 60_000L)))
        })
    }

    private fun liveFits() = JSONArray().apply {
        fun link(i: Int, len: Int, recipe: Boolean = false) = LiveParty.Link("https://cdn$i.example/live/" + "p/".repeat(len) + "index.m3u8", true,
            if (recipe) """{"headers":{"Referer":"https://site.example/"},"k":"${"x".repeat(len)}"}""" else null)
        val titles = listOf(
            LiveParty.Title("ch1", "Sports 1", "Live", "https://logo.example/a.png", "S1", 200, "ch1", listOf(link(0, 5), link(1, 5)), 0),
            LiveParty.Title("ch2", "News", "", "https://logo.example/" + "l/".repeat(300) + "b.png", "N", 10, "ch2",
                (0 until 6).map { link(it, 120) }, 2),
            LiveParty.Title("ch3", "Movies", "HD", null, "M", 30, "ev:3", (0 until 10).map { link(it, 300, recipe = it % 2 == 0) }, 7),
            LiveParty.Title("ch4", "Big", "", null, "B", 0, "ch4", listOf(link(0, 2_000)), 0),
            LiveParty.Title("ch5", "Bad", "", null, "B", 0, "ch5", listOf(link(0, 1)), 3),
            LiveParty.Title("ch6", "Empty", "", null, "E", 0, "ch6", emptyList(), 0),
        )
        for (t in titles) for (max in listOf(LiveParty.MAX_TITLE_BYTES, 1_500)) {
            val f = LiveParty.fit(t, max)
            put(case(JSONObject().put("title", if (t.link in t.links.indices) t.toJson() else t.toJson().put("note", "link out of range"))
                .put("max", max), f?.toJson()))
        }
    }

    @Test fun writesTheGoldenFile() {
        val all = JSONObject()
            .put("about", "Watch-party rules as the Android TV works them out: each case is its input and the TV's answer. " +
                "Made by nightcap-tv PartyGoldenTest; do not edit by hand.")
            .put("normalName", normalNames()).put("ids", ids()).put("rounded", roundeds()).put("copies", copies())
            .put("fileOf", fileOfs()).put("version", versions()).put("member", members()).put("copyFor", copyFors()).put("decide", decides())
            .put("partySync", partySync()).put("liveSync", liveSync()).put("liveFit", liveFits())
        // (Gradle runs unit tests from the app module.)
        val out = File("../../nightcap-party/golden/party-tv.json").canonicalFile
        out.parentFile.mkdirs()
        out.writeText(all.toString(1) + "\n")
        assertTrue(out.length() > 0)
    }
}
