package local.nightcap

import local.nightcap.LiveSync.Moment
import org.json.JSONArray
import org.json.JSONObject

/**
 * A live channel's party, the parts that don't need a screen (kept apart so they can be tested on their
 * own): the channel as the host's TV shares it (its title in the party's snap, made to fit the relay's
 * message limit), the party's moment in a snap, how a seat is worded and how a few names are said.
 *
 * Everyone plays the host's links: the host's TV shares the streams its own server gave it for the
 * source playing (a recipe stream with its recipe, passed through untouched), and the index of the one
 * it plays. A friend's TV that can't play that one tries the others, for itself only.
 */
object LiveParty {
    /** The relay's message limit (PROTOCOL.md), less room for the rest of the command around the title. */
    const val MAX_TITLE_BYTES = 4096 - 400

    /** One shared stream. [recipe]: the household's own handler's recipe, as JSON text (null for a plain one). */
    data class Link(val url: String, val hls: Boolean, val recipe: String?) {
        fun toJson(): JSONObject = JSONObject().put("url", url).put("hls", hls).apply { recipe?.let { put("recipe", JSONObject(it)) } }
    }

    /**
     * The channel as shared: its card's [id] and [name], the line under its name ([meta]), its look
     * ([logo], [mono], [hue]), the source playing ([src]: an event's member channel, else the card's id),
     * that source's [links] and the one the host plays ([link]).
     */
    data class Title(val id: String, val name: String, val meta: String, val logo: String?, val mono: String, val hue: Int,
                     val src: String, val links: List<Link>, val link: Int) {
        val playing: Link get() = links[link]

        fun toJson(): JSONObject = JSONObject().put("kind", "live").put("id", id).put("name", name).put("meta", meta)
            .put("mono", mono).put("hue", hue).put("src", src).put("link", link)
            .put("links", JSONArray(links.map { it.toJson() }))
            .apply { logo?.let { put("logo", it) } }
    }

    /** Whether a party title is a live channel's. */
    fun isLive(title: JSONObject?): Boolean = title?.optString("kind") == "live"

    /** The size [o] goes out at: Android's JSON writes each "/" as "\/" (counted from the text without
     *  those, so it's the same whichever JSON library wrote it). */
    fun bytes(o: JSONObject): Int {
        val s = o.toString().replace("\\/", "/")
        return s.toByteArray().size + s.count { it == '/' }
    }

    /** [t] made to fit [max] bytes: its logo goes first (the screens show its short name), then the links
     *  after the one playing (the last first), then those before it. Null when even the one playing alone
     *  doesn't fit (the channel can't be shared). */
    fun fit(t: Title, max: Int = MAX_TITLE_BYTES): Title? {
        if (t.links.isEmpty() || t.link !in t.links.indices) return null
        var cur = t
        if (bytes(cur.toJson()) <= max) return cur
        cur = cur.copy(logo = null)
        while (bytes(cur.toJson()) > max && cur.links.size > cur.link + 1) cur = cur.copy(links = cur.links.dropLast(1))
        while (bytes(cur.toJson()) > max && cur.link > 0) cur = cur.copy(links = cur.links.drop(1), link = cur.link - 1)
        return cur.takeIf { bytes(it.toJson()) <= max }
    }

    /** A snap's live title, or null when it isn't one (or makes no sense). */
    fun parse(o: JSONObject?): Title? {
        if (!isLive(o)) return null
        o!!
        val a = o.optJSONArray("links") ?: return null
        val links = (0 until a.length()).mapNotNull { i ->
            val l = a.optJSONObject(i) ?: return@mapNotNull null
            val url = l.optString("url").takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            Link(url, l.optBoolean("hls", true), l.optJSONObject("recipe")?.toString())
        }
        val link = o.optInt("link", -1)
        val id = o.optString("id").takeIf { it.isNotEmpty() } ?: return null
        if (link !in links.indices) return null
        fun str(k: String) = o.optString(k).takeIf { it.isNotEmpty() && it != "null" }
        return Title(id, o.optString("name"), str("meta").orEmpty(), str("logo"), str("mono") ?: "TV", o.optInt("hue"),
            str("src") ?: id, links, link)
    }

    // ---------- The party's moment ----------

    /** The party's anchor in a snap: a segment's number and the ms into it ([seq] given), else a clock
     *  stamp (a stamp is a date, never 0); null when the host's stream names no moment (a plain TS
     *  stream, or not read yet): everyone plays near the live edge. */
    fun anchorOf(pos: Long, seq: Long?): Moment? = when {
        seq != null -> Moment.Segment(seq, pos)
        pos > 0 -> Moment.Stamp(pos)
        else -> null
    }

    /** A moment as a snap says it: (pos, seq). */
    fun posOf(m: Moment?): Pair<Long, Long?> = when (m) {
        is Moment.Stamp -> m.ms to null
        is Moment.Segment -> m.ms to m.seq
        null -> 0L to null
    }

    /** The same timeline named afresh at relay time [now] (the host's TV, once a minute: a segment named a
     *  minute ago may have left the windows). A stamp moves on by the time gone by; a segment is the one
     *  at the anchor's target in this TV's [window]. Null when this TV can't place the anchor. */
    fun refreshed(anchor: Moment, at: Long, now: Long, window: List<LiveSync.Seg>): Moment? = when (anchor) {
        is Moment.Stamp -> Moment.Stamp(anchor.ms + (now - at))
        is Moment.Segment -> LiveSync.target(anchor, at, now, null, window)?.let { LiveSync.momentAt(it, null, window) }
    }

    /** The order a TV tries the shared links in: the one the host plays, then the rest in turn. */
    fun order(count: Int, link: Int): List<Int> = (0 until count).map { (link + it) % count }

    // ---------- Words ----------

    /** What a TV says of itself (its status, sent only when it changes): [key] on the wire, [words] on seats. */
    enum class Word(val key: String, val words: String) {
        IN("in", "In step"),
        TUNING("tuning", "Tuning in…"),
        OFF("off", "May be a few seconds off"),
        PAUSED("paused", "Paused"),
        SLOW("slow", "Slow internet"),
        CANT("cant", "Can't play here"),
        /** Out of the player (Home, another app, asleep) but still in the party. */
        AWAY("away", "Away");

        companion object {
            fun of(key: String?): Word? = values().firstOrNull { it.key == key }
        }
    }

    fun status(w: Word): JSONObject = JSONObject().put("live", true).put("word", w.key)

    enum class Tone { OK, WARN, DIM, BAD }

    /** A seat's one word and its colour: Away when the TV isn't here, else what it last said ("Tuning in…"
     *  before it has said anything); the host's starts "Host · ". */
    fun seat(host: Boolean, here: Boolean, status: JSONObject?): Pair<String, Tone> {
        if (!here) return "Away" to Tone.DIM
        val w = status?.takeIf { it.optBoolean("live") }?.let { Word.of(it.optString("word")) } ?: Word.TUNING
        val tone = when (w) {
            Word.IN -> Tone.OK
            Word.TUNING, Word.PAUSED, Word.AWAY -> Tone.DIM
            Word.OFF, Word.SLOW -> Tone.WARN
            Word.CANT -> Tone.BAD
        }
        return (if (host) "Host · ${w.words}" else w.words) to tone
    }

    /** What a TV playing the party's link says after a check: behind (its stream hasn't got there) is its
     *  connection; ahead (the moment has left its stream) is a few seconds off; else in step. */
    fun wordFor(action: LiveSync.Action): Word = when (action) {
        is LiveSync.Action.Behind -> Word.SLOW
        is LiveSync.Action.Ahead -> Word.OFF
        else -> Word.IN
    }

    /** A few people as one line, the host first: one or two by name ("Test", "Test and Rohan"), more as
     *  the first and a count ("Test and 8 others"). Empty for nobody. */
    fun names(names: List<String>): String = when (names.size) {
        0 -> ""
        1 -> names[0]
        2 -> "${names[0]} and ${names[1]}"
        else -> "${names[0]} and ${names.size - 1} others"
    }

    /** "… are watching" / "… is watching" for [names]. */
    fun watchingLine(names: List<String>): String =
        if (names.isEmpty()) "" else names(names) + if (names.size == 1) " is watching" else " are watching"
}
