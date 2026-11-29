package local.nightcap

import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Which file everyone plays in a watch party (pure, for tests).
 *
 * Every home's TV tells the room all the files it can play for the title (PartyCheck.copies), each by its
 * ids, keyed with the party's code so they mean nothing outside it: one from its torrent id and file name,
 * one from its file name and exact size. Two homes have the same file when ANY id is shared (one server may
 * see a file's exact size, another not). The host's TV puts every home's files into one list and picks the
 * file the most homes have (ready from a reliable source first), among those the host can play itself; its
 * homes' own servers' rankings break ties, the host's last. The pick carries that file and, as backups, the
 * next files of the same cut. Every TV, the host's too, plays the first of them it has, in the pick's order,
 * so everyone fails over to the same backup. Only a TV with none of them plays a close copy (same torrent,
 * same length, or same quality and nearly the same size), and after it opens, a running length more than 5 s
 * off is another version. Ids never carry a file name or link, only these hashes.
 */
object PartyMatch {
    data class Source(
        val filename: String, val size: Long, val sizeExact: Boolean, val infoHash: String?,
        val resolution: String, val cached: Boolean?, val plugin: Boolean, val youtube: String? = null,
        /** How long it runs, as its server read it (0: not read), and its audio languages (empty: not said). */
        val seconds: Long = 0, val languages: List<String> = emptyList(),
        /** The service its source says it's on (null: a direct file, a plugin's) and the source's own type for it. */
        val service: String? = null, val kind: String? = null,
    )

    /**
     * The party's file: [files] the ids of the file everyone plays, then of its backups (the same cut), in
     * order; [torrent] that file's torrent-only id ("" without one); its quality, size (rounded) and running
     * length (0: not known); its audio [language] ("": not known) and the title's own ([original]: what a
     * file that doesn't say its language is taken to be).
     */
    data class Pick(val files: List<List<String>>, val torrent: String, val quality: String, val size: Long, val lengthMs: Long,
                    val language: String = "", val original: String = "") {
        /** Nothing to compare by (nobody's files could be told apart). */
        val empty get() = files.isEmpty() && torrent.isEmpty() && lengthMs <= 0 && size <= 0
    }

    enum class Copy(val word: String) {
        /** The party's very file. */
        EXACT("exact"),
        /** One of its backups, or a copy of the same cut: in step. */
        CLOSE("close"),
        DIFFERENT("different"), NONE("none"), NOT_READY("notReady"),
        /** None of the party's files or close to them: this TV's own pick, kept in time but maybe off. */
        OTHER("other"),
        /** Files, but none in the party's language. */
        LANGUAGE("language"),
        /** Nobody's files could be compared (plugin streams, say): each TV plays its own. */
        UNSURE("unsure"),
    }

    private const val CLOSE_SIZE = 0.02
    /** The most files a pick carries (the party's and its backups): about 400 bytes of the host's command. */
    const val MAX_PICK_FILES = 12
    /** A copy whose running length is more than this off the host's runs out of step: another version. */
    private const val DIFFERENT_LENGTH_MS = 5_000L
    private val ID = Regex("[0-9a-f]{12}")

    /** A file name as every server writes it: no folders, lower case, separators as one space. */
    fun normalName(name: String): String =
        name.substringAfterLast('/').substringAfterLast('\\').lowercase().replace(Regex("[\\s._\\-]+"), " ").trim()

    /** The source's ids for the party with this [partyCode] (none for a plugin's stream or one without a
     *  file name: it can't be told apart from others). */
    fun ids(partyCode: String, s: Source): List<String> {
        // (The same YouTube video, by its id.)
        s.youtube?.let { return listOf(hmac(partyCode, "yt|$it")) }
        if (s.plugin) return emptyList()
        val name = normalName(s.filename)
        if (name.isEmpty()) return emptyList()
        val out = ArrayList<String>(2)
        hash(s)?.let { out += hmac(partyCode, "ih|$it|$name") }
        if (s.sizeExact && s.size > 0) out += hmac(partyCode, "ns|$name|${s.size}")
        return out
    }

    /** The source's torrent-only id (null without a torrent id): the same download, maybe another file of it. */
    fun torrent(partyCode: String, s: Source): String? =
        if (s.youtube != null || s.plugin) null else hash(s)?.let { hmac(partyCode, "ih|$it") }

    private fun hash(s: Source) = s.infoHash?.lowercase()?.takeIf { Regex("[0-9a-f]{40}").matches(it) }

    /** How surely a file plays at once: 2 the source says it's ready (on the service it names), 1 a direct
     *  file or not said (a free site may refuse it), 0 not downloaded yet. */
    fun readiness(s: Source): Int = when {
        s.cached == false -> 0
        s.cached == true && s.service != null -> 2
        else -> 1
    }

    /** A size rounded to 0.5%: enough for a close copy, not a byte count that names a release. */
    fun rounded(size: Long): Long {
        if (size <= 0) return 0
        val step = maxOf(1L, size / 200)
        return (size / step) * step
    }

    // ---------- What each home says ----------

    /** One file a home has, as its TV says it to the room (never a name or link): its ids, quality, audio
     *  languages, readiness (see [readiness]) and running seconds (0: not read). */
    data class FileInfo(val ids: List<String>, val quality: String, val languages: List<String>, val ready: Int, val seconds: Long) {
        /** As sent: "id.id|quality|lang,lang|ready|seconds". */
        fun text(): String = "${ids.joinToString(".")}|$quality|${languages.joinToString(",")}|$ready|${if (seconds > 0) seconds else ""}"
    }

    /** A file as a TV said it; null when it makes no sense. */
    fun fileOf(text: String): FileInfo? {
        val p = text.split('|')
        if (p.size != 5) return null
        val ids = p[0].split('.').filter { it.isNotEmpty() }
        if (ids.isEmpty() || ids.size > 3 || ids.any { !ID.matches(it) }) return null
        val ready = p[3].toIntOrNull()?.takeIf { it in 0..2 } ?: return null
        val seconds = if (p[4].isEmpty()) 0L else p[4].toLongOrNull()?.takeIf { it in 1..1_000_000 } ?: return null
        return FileInfo(ids, p[1].take(12), languagesOf(p[2].split(',')), ready, seconds)
    }

    /** A source as this TV says it; null for one that can't be told apart. */
    fun infoOf(partyCode: String, s: Source): FileInfo? {
        val ids = ids(partyCode, s).ifEmpty { return null }
        return FileInfo(ids, s.resolution, languagesOf(s.languages), readiness(s), maxOf(0L, s.seconds))
    }

    /** One home's files, in its own server's order (its quality and language first). */
    data class Home(val id: String, val host: Boolean, val files: List<FileInfo>)

    /** What the host's TV knows of its own files that it doesn't say: by id, their torrent-only id and size. */
    data class Local(val torrent: String?, val size: Long)

    /** The party's file: its pick, how many homes have it; and each language's count of homes. */
    data class Version(val pick: Pick, val homes: Int, val languages: Map<String, Int>)

    /**
     * The host's pick from every home's files ([homes]; [local]: the host's own files' details, by id).
     * The party's language first: [language] if any home has it, else the one most homes have ready (ties: the
     * first of [wanted], the host's own wish, then [original], then one the host has). A file that doesn't say
     * its language is taken as [original]. Then, among the files the host can play (ready, if it has any
     * ready), the one the most homes have ready from a reliable source, then ready at all, then at all; then
     * the homes' own rankings (the sum of its places in their lists), then the host's. [hostsOwn]: the host's
     * own first file. Nobody sharing any file: the cut (files within 5 s of each other's length) the most homes
     * have, the host's file in it if it has one. Null when nobody has anything.
     */
    private val QUALITY_STEP = mapOf("480p" to 1, "720p" to 2, "1080p" to 3, "4K" to 4)

    fun version(homes: List<Home>, local: Map<String, Local>, language: String?, wanted: List<String>, original: String?,
                hostsOwn: Boolean = false, quality: String? = null): Version? {
        if (homes.all { it.files.isEmpty() }) return null
        val orig = languagesOf(listOfNotNull(original)).firstOrNull().orEmpty()
        // (A file that doesn't say, the title's own language unknown too: in any language, counted in none.)
        fun langs(f: FileInfo) = f.languages.ifEmpty { listOfNotNull(orig.takeIf { it.isNotEmpty() }) }
        // (Languages: how many homes have each, counting the files a home has ready when it has any.)
        val counts = HashMap<String, Int>()
        for (h in homes) {
            val counted = h.files.filter { it.ready > 0 }.ifEmpty { h.files }
            counted.flatMap(::langs).toSet().forEach { counts[it] = (counts[it] ?: 0) + 1 }
        }
        val host = homes.indexOfFirst { it.host }
        val order = wanted.map { it.lowercase() } + listOfNotNull(orig.takeIf { it.isNotEmpty() })
        val lang = language?.lowercase()?.takeIf { (counts[it] ?: 0) > 0 }
            ?: counts.keys.sortedWith(compareByDescending<String> { counts[it] }
                .thenBy { order.indexOf(it).let { i -> if (i < 0) Int.MAX_VALUE else i } }
                .thenBy { l -> if (host >= 0 && homes[host].files.any { l in langs(it) }) 0 else 1 }
                .thenBy { it }).firstOrNull().orEmpty()
        val lists = homes.map { h -> h.files.filter { lang.isEmpty() || langs(it).isEmpty() || lang in langs(it) } }
        // (The same file in several homes: one group, joined by any shared id.)
        data class F(val home: Int, val at: Int, val f: FileInfo)
        val all = lists.flatMapIndexed { h, l -> l.mapIndexed { i, f -> F(h, i, f) } }
        if (all.isEmpty()) return null
        val parent = IntArray(all.size) { it }
        fun root(i: Int): Int { var x = i; while (parent[x] != x) x = parent[x]; return x }
        val byId = HashMap<String, Int>()
        all.forEachIndexed { i, x -> x.f.ids.forEach { id -> byId[id]?.let { parent[root(i)] = root(it) } ?: run { byId[id] = i } } }
        val groups = all.indices.groupBy { root(it) }.values.map { g -> g.map { all[it] } }
        val hostReady = host >= 0 && lists[host].any { it.ready > 0 }
        fun homesWhere(g: List<F>, min: Int) = g.filter { it.f.ready >= min }.map { it.home }.toSet().size
        // (A home's place for a group: its best file in it, else after all its files.)
        fun places(g: List<F>) = lists.indices.sumOf { h -> g.filter { it.home == h }.minOfOrNull { it.at } ?: lists[h].size }
        fun hostAt(g: List<F>) = g.filter { it.home == host }.minOfOrNull { it.at } ?: Int.MAX_VALUE
        // (The host's wish for quality, after how many homes have it: its own quality ("1080p") first, or for
        // "best" the sharpest; none given: not looked at.)
        fun qualityRank(g: List<F>): Int {
            val q = g.first().f.quality
            return when {
                quality.isNullOrEmpty() -> 0
                quality == "best" -> QUALITY_STEP[q] ?: 0
                q.equals(quality, ignoreCase = true) -> 10
                else -> 0
            }
        }
        val rank = compareByDescending<List<F>> { homesWhere(it, 2) }.thenByDescending { homesWhere(it, 1) }
            .thenByDescending { homesWhere(it, 0) }.thenByDescending { qualityRank(it) }.thenBy { places(it) }.thenBy { hostAt(it) }
        // (The host's TV keeps the party's time: a file it can play, and has ready when it has any ready.)
        val playable = groups.filter { g -> host < 0 || lists[host].isEmpty() || g.any { it.home == host && (it.f.ready > 0 || !hostReady) } }
        val ranked = playable.sortedWith(rank)
        val winner = if (hostsOwn && host >= 0 && lists[host].isNotEmpty()) {
            val first = lists[host].indexOfFirst { it.ready > 0 }.takeIf { it >= 0 } ?: 0
            ranked.first { g -> g.any { it.home == host && it.at == first } }
        } else ranked.first()
        val seconds = HashMap<List<F>, Long>()
        fun secondsOf(g: List<F>) = seconds.getOrPut(g) { g.map { it.f.seconds }.filter { it > 0 }.sorted().let { if (it.isEmpty()) 0L else it[it.size / 2] } }
        fun localOf(g: List<F>) = g.filter { it.home == host }.minByOrNull { it.at }?.let { x -> x.f.ids.firstNotNullOfOrNull { local[it] } }
        // (Backups of a file: the host's other files of the same cut, by the same ranking: the same torrent, or
        // known to run as long.)
        fun withBackups(w: List<F>): List<List<F>> {
            val t = localOf(w)?.torrent
            val s = secondsOf(w)
            return listOf(w) + ranked.filter { g ->
                g !== w && g.any { it.home == host } &&
                    ((t != null && localOf(g)?.torrent == t) || (s > 0 && sameLength(secondsOf(g) * 1000, s * 1000)))
            }
        }
        var chosen = withBackups(winner)
        if (homesWhere(winner, 0) <= 1 && homes.size > 1 && !hostsOwn) {
            // (Nobody shares a file the host can play: the cut most homes have, by running length, among those
            // with a file the host can play (the host keeps the party's time); its ready file in it first.)
            val timed = groups.filter { secondsOf(it) > 0 }
            val hosts = timed.filter { g -> g in playable && (host < 0 || lists[host].isEmpty() || g.any { it.home == host }) }
            val cuts = hosts.map { g -> timed.filter { sameLength(secondsOf(it) * 1000, secondsOf(g) * 1000) } }
            val cut = cuts.maxWithOrNull(compareBy<List<List<F>>> { c -> c.flatten().map { it.home }.toSet().size }
                .thenByDescending { c -> c.minOf { hostAt(it) } })
            if (cut != null && cut.flatten().map { it.home }.toSet().size > 1)
                chosen = cut.sortedWith(compareBy<List<F>> { g -> if (g.any { it.home == host && it.f.ready > 0 }) 0 else 1 }
                    .thenBy { hostAt(it) }.then(rank))
        }
        val first = chosen.first()
        val mine = localOf(first)
        val pick = Pick(chosen.take(MAX_PICK_FILES).map { g -> g.flatMap { it.f.ids }.distinct() }, mine?.torrent.orEmpty(),
            first.firstOrNull { it.home == host }?.f?.quality ?: first.first().f.quality, rounded(mine?.size ?: 0),
            secondsOf(first) * 1000, lang, orig)
        return Version(pick, homesWhere(first, 0), counts)
    }

    // ---------- Each TV's file for the pick ----------

    /** The best of [sources] for the party's [pick]: in its language, the first of the pick's files this TV has
     *  (in the pick's order; ready before not downloaded); else the close copy: the same torrent (not another
     *  cut), the same length, or the same quality and nearly the same size; null when nothing comes near. */
    fun choose(partyCode: String, sources: List<Source>, pick: Pick): Pair<Int, Copy>? {
        // (Another language is never the party's file: everyone hears the same.)
        val ok = sources.indices.filter { speaks(sources[it], pick.language, pick.original) }
        return chooseIn(partyCode, ok.map { sources[it] }, pick)?.let { (i, copy) -> ok[i] to copy }
    }

    /** How one source stands against the party's [pick] (the player's own file). */
    fun copyFor(partyCode: String, s: Source, pick: Pick): Copy = when {
        pick.empty -> Copy.UNSURE
        !speaks(s, pick.language, pick.original) -> Copy.LANGUAGE
        else -> choose(partyCode, listOf(s), pick)?.second ?: Copy.OTHER
    }

    /** A language tag that says nothing ("und": undetermined; "mul", "zxx", "unk"). */
    private val NO_LANGUAGE = setOf("", "und", "unk", "mul", "mis", "zxx", "null")

    /** [languages] lower case, without tags that say nothing. */
    fun languagesOf(languages: List<String>): List<String> = languages.map { it.trim().lowercase() }.filter { it !in NO_LANGUAGE }.distinct()

    /** Whether [s] has the audio [language]: "" yes; a source that doesn't say is taken as [original]
     *  (and, that unknown too, yes). */
    fun speaks(s: Source, language: String, original: String = ""): Boolean {
        if (language.isEmpty()) return true
        val langs = languagesOf(s.languages).ifEmpty { languagesOf(listOf(original)) }
        return langs.isEmpty() || langs.any { it.equals(language, ignoreCase = true) }
    }

    private fun chooseIn(partyCode: String, sources: List<Source>, pick: Pick): Pair<Int, Copy>? {
        var notReady: Int? = null
        val ids = sources.map { ids(partyCode, it) }
        // The party's file, then its backups, in the pick's order (everyone tries them the same way).
        for ((k, want) in pick.files.withIndex()) {
            val hits = sources.indices.filter { i -> ids[i].any { it in want } }
            hits.firstOrNull { sources[it].cached != false }?.let { return it to if (k == 0) Copy.EXACT else Copy.CLOSE }
            if (notReady == null) notReady = hits.firstOrNull()
        }
        // (The party file's torrent under another name: the same download, maybe another file of it, so only
        // when its length isn't another cut's.)
        if (pick.torrent.isNotEmpty()) {
            val same = sources.indices.filter { i ->
                torrent(partyCode, sources[i]) == pick.torrent &&
                    (sources[i].seconds <= 0 || pick.lengthMs <= 0 || sameLength(sources[i].seconds * 1000, pick.lengthMs))
            }
            same.firstOrNull { sources[it].cached != false }?.let { return it to Copy.CLOSE }
            if (notReady == null) notReady = same.firstOrNull()
        }
        // (A copy whose server read it runs as long is the same cut.)
        if (pick.lengthMs > 0) {
            val long = sources.indices.filter { i -> !sources[i].plugin && sameLength(sources[i].seconds * 1000, pick.lengthMs) }
            long.firstOrNull { sources[it].cached != false }?.let { return it to Copy.CLOSE }
            if (notReady == null) notReady = long.firstOrNull()
        }
        // (The party's file there but not downloaded yet: a close copy that's ready plays in step now.)
        if (pick.size > 0 && pick.quality.isNotEmpty()) {
            val close = sources.indices.filter { i ->
                val s = sources[i]
                // (A copy whose server read it runs another length is another cut, however close its size.)
                !s.plugin && s.size > 0 && s.resolution.equals(pick.quality, ignoreCase = true) &&
                    (s.seconds <= 0 || pick.lengthMs <= 0 || sameLength(s.seconds * 1000, pick.lengthMs)) &&
                    kotlin.math.abs(s.size - pick.size).toDouble() / pick.size <= CLOSE_SIZE
            }.sortedBy { kotlin.math.abs(sources[it].size - pick.size) }
            close.firstOrNull { sources[it].cached != false }?.let { return it to Copy.CLOSE }
            if (notReady == null) notReady = close.firstOrNull()
        }
        return notReady?.let { it to Copy.NOT_READY }
    }

    /** Once this TV's copy has opened: a different version when its length is more than 5 s off the
     *  host's (an extended cut), else [copy] as it was. */
    fun afterOpening(copy: Copy, myLengthMs: Long, hostLengthMs: Long): Copy {
        // (The party's very file: its length is the host's, whatever an early reading says.)
        if (copy == Copy.EXACT || myLengthMs <= 0 || hostLengthMs <= 0) return copy
        return if (kotlin.math.abs(myLengthMs - hostLengthMs) > DIFFERENT_LENGTH_MS) Copy.DIFFERENT else copy
    }

    /** Two running lengths within 5 s of each other (both known): the same cut. A 25 fps copy of a 24 fps
     *  film runs 4% shorter: another version. */
    fun sameLength(aMs: Long, bMs: Long): Boolean =
        aMs > 0 && bMs > 0 && kotlin.math.abs(aMs - bMs) <= DIFFERENT_LENGTH_MS

    /** HMAC-SHA256 of [text] keyed with the party code, its first 12 hex digits (48 bits: plenty to tell a
     *  few thousand files apart, and small in a message). */
    private fun hmac(partyCode: String, text: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(partyCode.toByteArray(), "HmacSHA256"))
        return mac.doFinal(text.toByteArray()).take(6).joinToString("") { "%02x".format(it) }
    }
}
