package local.nightcap

import org.json.JSONArray
import org.json.JSONObject

/**
 * A watch party's check before it starts (pure, for tests): each TV reads its own server's sources
 * for the title (the same play answer its player then uses) and tells the room every file it can play;
 * the host's TV picks the party's file from everyone's (PartyMatch.version); then each TV, the host's
 * too, finds that file (or its backups, in order) among its own.
 */
object PartyCheck {
    /** One source of the play answer, as the check needs it. [link]: its address, or YouTube id. */
    class Candidate(val link: String, val match: PartyMatch.Source, val file: PlayOrder.File) {
        /** One the party plays: it has a link, and its name doesn't say it's another episode or title. */
        val usable get() = link.isNotEmpty() && !file.suspect && !file.dead
    }

    /** What a TV found: its file's link (to play first) and how it stands against the party's version. */
    data class Found(val link: String?, val copy: PartyMatch.Copy,
                     /** How many sources this TV's Nightcap has for the title, and the chosen file's quality
                      *  and size (for the room's steps and its "close match" line). */
                     val sources: Int = 0, val quality: String = "", val size: Long = 0)

    fun candidates(json: JSONObject): List<Candidate> {
        val a = json.optJSONArray("streams") ?: JSONArray()
        return (0 until a.length()).mapNotNull { i ->
            val s = a.optJSONObject(i) ?: return@mapNotNull null
            // (A YouTube id the player wouldn't take: no link, as there.)
            val youtube = s.text("youtube")?.takeIf { YOUTUBE_ID.matches(it) }
            val link = youtube ?: s.text("url").orEmpty()
            val plugin = s.optBoolean("plugin")
            val audio = s.optJSONArray("fileAudio")?.strings()
            val res = s.optString("resolution")
            Candidate(link,
                PartyMatch.Source(s.optString("filename"), s.optLong("size"), s.optBoolean("sizeExact"), s.text("infoHash"),
                    res, if (s.isNull("cached") || !s.has("cached")) null else s.optBoolean("cached"), plugin, youtube,
                    s.optLong("seconds"), audio ?: s.optJSONArray("languages")?.strings().orEmpty(), s.text("service"), s.text("kind")),
                PlayOrder.File("$i", s.optBoolean("verified", true),
                    suspect = s.text("otherEpisode") != null || s.text("otherLength") != null,
                    notDownloaded = s.has("cached") && !s.isNull("cached") && !s.optBoolean("cached"),
                    openable = link.isNotEmpty(), languages = audio ?: s.optJSONArray("languages")?.strings().orEmpty(),
                    fromHeader = audio != null, resolution = res, service = s.text("service"), kind = s.text("kind"),
                    seen = s.optBoolean("seen"), dead = s.optBoolean("dead")))
        }
    }

    /** This TV's files for the room, with what it keeps to itself about each (its torrent id and size): the
     *  usable ones, its player's first choice first (the saved language for this title, the title's own
     *  language), then in its server's order; the same file seen through several services once (ready if
     *  any is). */
    fun files(partyCode: String, json: JSONObject): List<Pair<PartyMatch.FileInfo, PartyMatch.Local>> {
        val all = candidates(json)
        val original = listOfNotNull(json.text("audioLanguage"), json.text("originalLanguage")).distinct().lastOrNull()
        val first = PlayOrder.next(all.map { it.file }, emptySet(), json.text("titleAudio"), null, original,
            now = System.currentTimeMillis())
        val order = listOf(first).filter { it >= 0 } + all.indices.filter { it != first }
        val out = ArrayList<Pair<PartyMatch.FileInfo, PartyMatch.Local>>()
        for (i in order) {
            val c = all.getOrNull(i)?.takeIf { it.usable } ?: continue
            val f = PartyMatch.infoOf(partyCode, c.match)?.let { it.copy(quality = it.quality.filter(Char::isLetterOrDigit).take(12),
                seconds = it.seconds.takeIf { s -> s <= 1_000_000 } ?: 0) } ?: continue
            val local = PartyMatch.Local(PartyMatch.torrent(partyCode, c.match), c.match.size)
            val at = out.indexOfFirst { (o, _) -> o.ids.any { it in f.ids } }
            if (at < 0) out += f to local
            else {
                val (o, l) = out[at]
                out[at] = o.copy(ids = (o.ids + f.ids).distinct().take(3), ready = maxOf(o.ready, f.ready),
                    seconds = if (o.seconds > 0) o.seconds else f.seconds) to l
            }
        }
        return out
    }

    /** This TV's files as said to the room (PartyMatch.FileInfo.text), never more than [MAX_BYTES] in all:
     *  those it could play now first (ready 1 or 2), then the rest, each in [files]' order (so a good file that
     *  came late isn't cut for one that isn't downloaded yet). */
    fun copies(partyCode: String, json: JSONObject): JSONArray {
        val out = JSONArray()
        var bytes = 2
        for ((f, _) in files(partyCode, json).sortedBy { it.first.ready == 0 }) {
            val t = f.text()
            if (bytes + t.length + 3 > MAX_BYTES) break
            bytes += t.length + 3
            out.put(t)
        }
        return out
    }

    /** A home's files as its TV said them (anything odd left out). */
    fun copiesOf(a: JSONArray?): List<PartyMatch.FileInfo> =
        if (a == null) emptyList() else (0 until a.length()).mapNotNull { i -> (a.opt(i) as? String)?.let(PartyMatch::fileOf) }

    /** The party's file as the host's command carries it. */
    fun pickJson(p: PartyMatch.Pick): JSONObject = JSONObject().put("files", JSONArray(p.files.map { JSONArray(it) }))
        .put("torrent", p.torrent).put("quality", p.quality).put("size", p.size).put("length", p.lengthMs)
        .put("language", p.language).put("original", p.original)

    /** The title's own language and the host's wish for it (its saved pick for this title, then its
     *  wanted language), for choosing the party's language. */
    fun original(json: JSONObject): String? = json.text("originalLanguage")
    fun wanted(json: JSONObject): List<String> = listOfNotNull(json.text("titleAudio"), json.text("audioLanguage")).distinct()

    /** This TV's file for the party's [pick] (the host's TV too): the party's file or its first backup this TV
     *  has, in the pick's order; a close copy; not downloaded yet; another copy of the title (it keeps time,
     *  maybe a little off); or none at all. */
    fun member(partyCode: String, json: JSONObject, pick: PartyMatch.Pick): Found {
        val all = candidates(json)
        val open = all.filter { it.usable }
        if (open.isEmpty()) return Found(null, PartyMatch.Copy.NONE, sources = all.size)
        // (Nobody's copies could be compared: each TV plays its own first choice.)
        if (pick.empty) return Found(null, PartyMatch.Copy.UNSURE, sources = all.size)
        // (Copies, but none in the party's language.)
        if (open.none { PartyMatch.speaks(it.match, pick.language, pick.original) })
            return Found(null, PartyMatch.Copy.LANGUAGE, sources = all.size)
        val (at, copy) = PartyMatch.choose(partyCode, open.map { it.match }, pick)
            ?: return Found(null, PartyMatch.Copy.OTHER, sources = all.size)
        // (The host's file not downloaded yet: the player's own order decides, as it does in the film.)
        return Found(open[at].link.takeIf { copy != PartyMatch.Copy.NOT_READY }, copy, sources = all.size,
            quality = open[at].match.resolution, size = open[at].match.size)
    }

    fun pickOf(p: JSONObject?): PartyMatch.Pick? = p?.let {
        val files = it.optJSONArray("files")?.let { a ->
            (0 until a.length()).mapNotNull { i -> a.optJSONArray(i)?.strings()?.filter { id -> id.isNotEmpty() }?.takeIf { l -> l.isNotEmpty() } }
        }.orEmpty().take(PartyMatch.MAX_PICK_FILES)
        PartyMatch.Pick(files, it.text("torrent").orEmpty(), it.optString("quality"), it.optLong("size"), it.optLong("length"),
            it.text("language").orEmpty(), it.text("original").orEmpty())
    }

    /** The most a TV's files take in its `copies` (the relay takes 3.5 KB with the title around them). */
    const val MAX_BYTES = 3400
    private val YOUTUBE_ID = Regex("[A-Za-z0-9_-]{11}")
    private fun JSONObject.text(key: String): String? = if (isNull(key)) null else optString(key).takeIf { it.isNotEmpty() }
    private fun JSONArray.strings() = (0 until length()).map { optString(it) }
}
