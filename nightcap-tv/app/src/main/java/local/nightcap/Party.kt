package local.nightcap

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.security.SecureRandom
import java.util.concurrent.TimeUnit

/**
 * Watch parties: this TV's connection to a party room on a relay (nightcap-party/PROTOCOL.md).
 *
 * App-wide, not a screen's: leaving the player doesn't leave the party. Everything here is read and
 * changed on the main thread; network answers are brought back to it. Screens [watch] it and read
 * [state] when told it changed.
 *
 * The relays come from this TV's Nightcap server (the profile list's "party"): its own, where this TV
 * starts parties (with a ticket from the server), and the household's, where it joins them too.
 * Requests to relays carry nothing of Nightcap's (no profile id, no server address): a client of their own.
 */
object Party {
    /** A party relay: its address (https, or http on a home network address: [home]), its name, and (the
     *  server's own) its id. */
    data class Relay(val url: String, val name: String, val home: Boolean, val relayId: String? = null)

    /** The server's party settings: where parties are started ([host]; null: none here) and found ([host]
     *  and [join]), and how the TVs time them. */
    data class Settings(val host: Relay?, val join: List<Relay>, val timings: Timings) {
        /** Every relay a code is looked for on: the server's, then the household's. */
        val relays: List<Relay> get() = listOfNotNull(host) + join
    }

    /** How the TVs time a party (ms). */
    data class Timings(
                        /** A film's first start is counted down this long (3-2-1) on every TV. */
                        val countdownMs: Long,
                        /** A jump in a playing party lands this far ahead, and everyone starts there together. */
                        val jumpWaitMs: Long,
                        /** The host's TV, fallen behind, holds everyone paused at most this long. */
                        val stallWaitMs: Long,
                        /** A TV further behind than this is "behind" (its viewer chooses: catch up or own pace). */
                        val behindMs: Long,
                        /** A party this TV can't get into in this long (its relay unreachable) is given up on. */
                        val joinGiveUpMs: Long,
                        /** The host's Start says "still finding a good match" this long, then "the best found". */
                        val goodMatchMs: Long)

    /** The room's limits, as its relay's welcome says them (today's until the first welcome): its places
     *  (the host's included), its longest life (on a live channel: [liveLifeMs], for a match day), and how
     *  long a member may be away before being dropped. */
    data class Limits(val maxPeople: Int = 10, val lifeMs: Long = 6 * 60 * 60 * 1000L, val awayMs: Long = 30 * 60 * 1000L,
                      val liveLifeMs: Long = 12 * 60 * 60 * 1000L)

    data class Member(val id: String, val name: String, val host: Boolean, val here: Boolean, val status: JSONObject?,
                      /** Their profile picture's name (Avatars), when their TV said one. */
                      val avatar: String? = null,
                      /** Their copies of a title ({title, list}: PartyCheck.copies), when their TV said them. */
                      val copies: JSONObject? = null)

    /** The host's latest command: [title] and [pick] as the host sent them; playing or paused at
     *  [pos] ms into the file as of relay time [at]. [n]: the room's number for it, only ever higher. */
    data class Snap(val n: Long, val title: JSONObject, val pick: JSONObject?, val playing: Boolean, val pos: Long, val at: Long,
                    /** Whether everyone's player should open it now (the host pressed Start); before that the
                     *  party room just shows what's picked. */
                    val open: Boolean = true,
                    /** This title has had its first start (the 3-2-1); a TV opening it now doesn't wait for one. */
                    val started: Boolean = false,
                    /** A pause the host's TV made while it catches up (it fell behind), not the host's own. */
                    val stall: Boolean = false,
                    /** The host's own timings (ms): a jump's wait and the first start's countdown. Every TV
                     *  follows the host's, not its own server's (people in a party can be on different servers). */
                    val jumpWait: Long = 0,
                    val countdown: Long = 0,
                    /** A live channel's party: the HLS segment number of its moment ([pos] is then the ms into
                     *  that segment); null when [pos] is a clock stamp, or for a film. */
                    val seq: Long? = null)

    enum class Link { CONNECTING, CONNECTED, RECONNECTING }

    /** Where this TV's party stands. [ended]: why it ended (then it's the last state until [forget]). */
    data class State(
        val code: String,
        val host: Boolean,
        val link: Link,
        val me: String? = null,
        val members: List<Member> = emptyList(),
        val snap: Snap? = null,
        val hostHere: Boolean = true,
        val ended: String? = null,
    )

    /** Why a party couldn't start or be joined. [NO_PARTIES]: not set up (no relay of the server's, or the
     *  relay makes no rooms); [TOO_MANY]: this home's parties for the hour are used up; [WRONG_CODES]: too
     *  many wrong codes tried from here; [SERVER]: the server or a relay answered with an error (the
     *  internet is fine); UNREACHABLE: the internet works but a relay doesn't answer (not running, or its
     *  address gone); OFFLINE: this TV has no internet. */
    enum class Problem { NO_PARTIES, NOT_FOUND, BUSY, OFFLINE, UNREACHABLE, CANCELLED, TOO_MANY, WRONG_CODES, SERVER }

    private const val PREFS = "party"
    private const val KEY_SAVED = "saved"
    private const val KEY_SESSION = "session"
    private const val KEY_STARTED = "started"
    // (Refused "full" this many times in a row: over.)
    private const val MAX_FULL = 3
    // (A host command not back after this long is from another moment: not sent again on reconnect.)
    private const val CMD_STALE_MS = 2 * 60 * 1000L
    // (A clock asked over a slower round trip than this is asked again a few times for a better one.)
    private const val GOOD_RTT_MS = 500L
    private const val PING_MS = 30_000L
    /** The clock is asked again this often while in a party: TV clocks drift apart over a long film. */
    private const val CLOCK_AGAIN_MS = 20 * 60 * 1000L
    // (An End is tried again, quietly, until the relay has it, for at most this long.)
    private const val END_TRY_MS = 30 * 60 * 1000L
    // Exactly this text: the Cloudflare relay answers it without waking the room.
    private const val PING = """{"t":"ping"}"""
    // What the relay takes: a message, and a status inside one.
    private const val MAX_MESSAGE = 4096
    private const val MAX_STATUS = 512
    private const val MAX_COPIES = 3584
    /** A title's copies are sent at most this many times (they're sent again as more files come). */
    private const val COPIES_PER_TITLE = 20
    /** End and Leave ask for OK twice: a second OK this soon after the first (a double press, a remote
     *  that sends twice) doesn't count. */
    const val CONFIRM_GAP_MS = 400L

    /** The party's own client: nothing of Nightcap's on its requests. */
    private val http: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        // (Socket-level pings too: a link that died while the TV slept, or with a Wi-Fi change, is
        // found within half a minute rather than shown as connected.)
        .pingInterval(30, TimeUnit.SECONDS)
        // (The protocol never redirects: a relay can't send the TV on to an address the check wouldn't allow.)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()
    private val main = Handler(Looper.getMainLooper())
    /** This TV's id in rooms, kept for good: after a restart (a crash, an update, a reboot) it takes its
     *  own place again rather than coming back as a second person (or finding the room full). */
    val session: String by lazy {
        prefs().getString(KEY_SESSION, null)?.takeIf { Regex("[a-z0-9]{24}").matches(it) }
            ?: randomId(24).also { prefs().edit().putString(KEY_SESSION, it).apply() }
    }
    /** The title the host has started for everyone (its first play), so a reopened player never starts
     *  it again; cleared when the host picks a title. */
    var startedTitle: String? = null
        set(value) {
            field = value
            // (Kept with the party: an app restart while the host has paused mustn't start it again.)
            if (::appContext.isInitialized) prefs().edit().putString(KEY_STARTED, value).apply()
        }
    /** Bumped when a host command is given up on (too old to send again after a reconnect): the player
     *  stops following its own copy of it. */
    var droppedCmds = 0
        private set

    /** The room's limits (its relay's welcome): past its life, or away longer than it keeps anyone, it's
     *  over for this TV; the party room shows its places. */
    var limits = Limits()
        private set
    /** The timings this party runs on: the server's as of its start or join, kept with the party (a party
     *  rejoined after an app restart keeps its own), so a profile list changing mid-party doesn't change
     *  them. Read only once in a party (set before its first connect, never cleared). */
    val inUse: Timings get() = lastTimings ?: error("No party yet")
    /** How long the host's Start says "still finding a good match" (the party's timings, else a minute). */
    val goodMatchMs: Long get() = lastTimings?.goodMatchMs ?: 60_000L
    private var lastTimings: Timings? = null

    /** The relay of the party this TV is in (its address, as the code card shows it); null outside one. */
    val relayUrl: String? get() = room?.relay

    private lateinit var appContext: Context
    private var room: Room? = null
    var state: State? = null
        private set
    private var socket: WebSocket? = null
    private var attempt = 0
    // The last status sent (said again after every welcome).
    private var lastStatus: String? = null
    // The last copies sent (said again after every welcome, like the status).
    private var lastCopies: String? = null
    /** The files last sent (sorted, with their title), the title they were for and how many sends it's had. */
    private var lastCopiesSet: String? = null
    private var copiesTitle: String? = null
    private var copiesSent = 0
    // The host's last command until the relay sends it back (sent on a link that had quietly died, it
    // goes again after the reconnect's welcome).
    private var unconfirmedCmd: JSONObject? = null
    private var unconfirmedAt = 0L
    // When the room last welcomed this TV (steady clock), and "full" refusals since.
    private var welcomedAt = 0L
    // When the link was lost (steady clock; 0 while connected): away longer than the room keeps anyone, over.
    private var lostAt = 0L
    // When the relay last said anything on this link (a quiet link may have died unnoticed).
    private var heardAt = 0L
    private var fullsInRow = 0
    // The clock's best round trip so far, and the room a clock retry is running for (one at a time).
    private var clockRtt = Long.MAX_VALUE
    private var clockRetryFor: Room? = null
    // Whether the room has welcomed this socket, and this TV in this room ever: a refusal before the
    // first welcome ends the party for this TV; after, a "full" is passing (many TVs reconnecting at once).
    private var welcomed = false
    private var everWelcomed = false
    // Bumped by every start, join and leave: an answer to an older one is dropped. Each Cancel bumps
    // its own (a join screen closing mustn't cancel a start on its way, nor the other way round).
    private var generation = 0
    @Volatile private var startGen = 0
    private var joinGen = 0
    // The start's request on its way (the ticket, then the room), cancelled by Cancel; whether a start runs.
    @Volatile private var startCall: okhttp3.Call? = null
    private var starting = false
    private val watchers = mutableListOf<() -> Unit>()

    /** relay time = SystemClock.elapsedRealtime() + this (measured on each connect); null until then. */
    @Volatile var clockOffset: Long? = null
        private set

    private data class Room(val relay: String, val roomId: String, val code: String, val hostToken: String?, val since: Long,
                            /** The party's timings, as of its start or join: kept with it. */
                            val timings: Timings,
                            /** The room had welcomed this TV before (a saved party, rejoined after an app restart). */
                            val welcomed: Boolean = false,
                            /** Its limits as last welcomed (a saved party), kept until the next welcome. */
                            val limits: Limits = Limits())

    fun init(context: Context) {
        appContext = context.applicationContext
        val r = saved()
        // (A saved party that can't be read is gone for good.)
        if (r == null) prefs().edit().remove(KEY_SAVED).remove(KEY_STARTED).apply()
        // (Host tokens of parties this TV is no longer in go.)
        hostTokens().edit().apply { hostTokens().all.keys.filter { it != r?.roomId }.forEach(::remove) }.apply()
        // A party this TV was in when the app stopped (a crash, an update): rejoined on its own relay with its
        // own timings, if it may still be on (whatever the server's settings say now).
        if (r != null) {
            // (What it was on isn't known yet: the longer of the two lives; the relay says if it's gone.)
            val life = maxOf(r.limits.lifeMs, r.limits.liveLifeMs)
            if (System.currentTimeMillis() - r.since < life) {
                // (Read before connecting: a connect to a room not yet known clears it.)
                val started = prefs().getString(KEY_STARTED, null)
                connect(r)
                startedTitle = started
            } else {
                hostTokens().edit().remove(r.roomId).apply()
                forget()
            }
        }
    }

    /** The relays and timings this TV's server names, or null (no parties offered). */
    fun settings(): Settings? = Profiles.partySettings()

    /** Whether this TV is in a party now (not one that has ended). */
    private fun inParty(): Boolean = state != null && state?.ended == null

    /** Whether "Watch together" shows: the server has a relay to start parties on, or this TV hosts one now. */
    fun canHost(): Boolean = settings()?.host != null || (inParty() && state?.host == true)

    /** Whether "Join party" shows: a relay to look codes up on is known, or this TV is in a party. */
    fun canJoin(): Boolean = settings()?.relays?.isNotEmpty() == true || inParty()

    /** How long a party lasts, in words ("6 hours"). */
    fun lifeWords(): String = (limits.lifeMs / 3_600_000).let { if (it == 1L) "1 hour" else "$it hours" }

    /** Relay time now, once the clock has been measured. */
    fun relayNow(): Long? = clockOffset?.let { SystemClock.elapsedRealtime() + it }

    /** Calls [onChange] (on the main thread) whenever [state] changes, until [unwatch]. */
    fun watch(onChange: () -> Unit) { watchers += onChange }
    fun unwatch(onChange: () -> Unit) { watchers -= onChange }

    // ---------- Starting and joining ----------

    /** No answer at all: this TV offline, or (its internet working) the party server not answering. */
    private fun noAnswer(): Problem = runCatching {
        val cm = appContext.getSystemService(android.net.ConnectivityManager::class.java)
        val caps = cm.getNetworkCapabilities(cm.activeNetwork)
        // (Wi-Fi up but its internet down (the router's line cut): offline, not the party server.)
        if (caps?.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET) == true &&
            caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED)) Problem.UNREACHABLE else Problem.OFFLINE
    }.getOrDefault(Problem.OFFLINE)

    /** Starts a party as its host: a ticket from this TV's server, then a room on the relay the ticket is
     *  for. [done] gets the code, or why not. A start while one is on its way is turned away (CANCELLED). */
    fun start(done: (Result<String>) -> Unit) {
        val s = settings() ?: return done(Result.failure(PartyError(Problem.NO_PARTIES)))
        if (starting) return done(Result.failure(PartyError(Problem.CANCELLED)))
        starting = true
        val mine = ++generation
        val mineStart = ++startGen
        background {
            val made = runCatching {
                // (A party is waited for on screen: no answer in 10 s, each step, is a failure to say.)
                val ticketReq = Request.Builder().url("${Server.url}/launcher/party/ticket").post(ByteArray(0).toRequestBody()).build()
                // (No answer from this TV's own server: its words, not the relay's.)
                val ticketAnswer = try { call(Feed.http.newBuilder().callTimeout(10, TimeUnit.SECONDS).build(), ticketReq, mineStart) }
                    catch (e: java.io.IOException) { throw PartyError(if (noAnswer() == Problem.OFFLINE) Problem.OFFLINE else Problem.SERVER) }
                val ticket = ticketAnswer.use { r ->
                    val body = r.body?.string().orEmpty()
                    if (!r.isSuccessful) throw PartyError(PartyAnswers.ticketProblem(r.code, body))
                    PartyAnswers.ticketOf(body) ?: throw PartyError(Problem.SERVER)
                }
                val roomReq = Request.Builder().url("${ticket.relay.url}/v1/rooms").header("Authorization", "Bearer ${ticket.ticket}")
                    .post(ByteArray(0).toRequestBody()).build()
                val o = call(http.newBuilder().callTimeout(10, TimeUnit.SECONDS).build(), roomReq, mineStart).use { r ->
                    val body = r.body?.string().orEmpty()
                    if (!r.isSuccessful) throw PartyError(PartyAnswers.roomProblem(r.code, body))
                    PartyAnswers.roomOf(body) ?: throw PartyError(Problem.SERVER)
                }
                // (The room keeps the ticket's relay: the profile list's may be older.)
                Room(ticket.relay.url, o.roomId, o.code, o.hostToken, System.currentTimeMillis(), s.timings)
            }
            main.post {
                if (mineStart == startGen) { starting = false; synchronized(this) { startCall = null } }
                // (Left, or started or joined another, meanwhile: this answer is for nobody.)
                // (A room made after all, for nobody, is left alone: the relay ends it in 2 minutes, and it
                // doesn't count against this home's hour.)
                if (mine != generation || mineStart != startGen) return@post done(Result.failure(PartyError(Problem.CANCELLED)))
                made.onSuccess { r ->
                    leaveQuietly()
                    connect(r)
                    done(Result.success(r.code))
                }.onFailure {
                    val problem = (it as? PartyError)?.problem ?: noAnswer()
                    // (Not set up: the server's settings have changed; the profile list is asked again, and the
                    // screens told, so their buttons follow it.)
                    if (problem == Problem.NO_PARTIES) background { if (runCatching { Profiles.fetch() }.isSuccess) main.post { changed() } }
                    done(Result.failure(PartyError(problem)))
                }
            }
        }
    }

    /** [req] on [client] as the start's request: kept so Cancel can cancel it. Runs on a background thread. */
    private fun call(client: OkHttpClient, req: Request, mineStart: Int): Response {
        val c = client.newCall(req)
        // (Kept only while this start is still the one on its way; cancelled just before: never sent.)
        synchronized(this) {
            if (mineStart != startGen) { c.cancel(); throw PartyError(Problem.CANCELLED) }
            startCall = c
        }
        return c.execute()
    }

    /** Joins the party with this 6-digit [code]: every relay known is asked for it at once, and the first
     *  that has it is joined (the others are called off). [done] gets nothing, or why not. */
    fun join(code: String, done: (Result<Unit>) -> Unit) {
        val s = settings()
        val relays = s?.relays.orEmpty()
        if (s == null || relays.isEmpty()) return done(Result.failure(PartyError(Problem.NO_PARTIES)))
        if (!Regex("\\d{6}").matches(code)) return done(Result.failure(PartyError(Problem.NOT_FOUND)))
        // (A join on its way is called off: this one replaces it.)
        joinCancel()
        val mine = ++generation
        val mineJoin = ++joinGen
        // (Each relay has 3 s to answer: one that's down doesn't hold the others up.)
        val client = http.newBuilder().callTimeout(3, TimeUnit.SECONDS).build()
        val arrived = mutableListOf<Pair<Int, PartyAnswers.Lookup>>()
        var settled = false
        var mineCalls: List<okhttp3.Call> = emptyList()
        fun finishJoin(result: Result<Pair<Relay, String>>) {
            if (settled) return
            settled = true
            mineCalls.forEach { it.cancel() }
            // (Settled: nothing kept of this join, nor its screen.)
            if (mineJoin == joinGen) joinCancel = {}
            if (mine != generation || mineJoin != joinGen) return done(Result.failure(PartyError(Problem.CANCELLED)))
            result.onSuccess { (relay, roomId) ->
                // (The code of the party this TV is already in: nothing changes.)
                if (roomId == room?.roomId && state?.ended == null) return@onSuccess done(Result.success(Unit))
                // (Joining the party you host, from the same TV: you're its host.)
                val token = hostTokenFor(roomId)
                leaveQuietly()
                connect(Room(relay.url, roomId, code, token, System.currentTimeMillis(), s.timings))
                done(Result.success(Unit))
            }.onFailure { done(Result.failure(it)) }
        }
        fun answered(i: Int, lookup: PartyAnswers.Lookup) {
            if (settled) return
            arrived += i to lookup
            when (val d = PartyAnswers.decide(arrived, relays.size)) {
                is PartyAnswers.Decision.Join -> finishJoin(Result.success(relays[d.index] to d.roomId))
                is PartyAnswers.Decision.Fail -> finishJoin(Result.failure(PartyError(d.problem ?: noAnswer())))
                PartyAnswers.Decision.Wait -> {}
            }
        }
        mineCalls = relays.mapIndexed { i, relay ->
            client.newCall(Request.Builder().url("${relay.url}/v1/codes/$code").build()).also { c ->
                c.enqueue(object : okhttp3.Callback {
                    override fun onFailure(call: okhttp3.Call, e: java.io.IOException) {
                        main.post { answered(i, PartyAnswers.Lookup.NoAnswer) }
                    }
                    override fun onResponse(call: okhttp3.Call, response: Response) {
                        val lookup = runCatching { response.use { PartyAnswers.lookupOf(it.code, it.body?.string().orEmpty()) } }
                            .getOrDefault(PartyAnswers.Lookup.NoAnswer)
                        main.post { answered(i, lookup) }
                    }
                })
            }
        }
        // (Called off (its screen left): the lookups go, and the answer is for nobody.)
        joinCancel = { finishJoin(Result.failure(PartyError(Problem.CANCELLED))) }
    }

    private var joinCancel: () -> Unit = {}

    class PartyError(val problem: Problem) : Exception(problem.name)

    /** The title the host has just picked, before the room has sent it back (null otherwise). */
    val pendingTitle: JSONObject?
        get() = if (state?.host == true) unconfirmedCmd?.optJSONObject("snap")?.optJSONObject("title") else null

    /** A start on its way is dropped (Cancel): its request is cancelled, and its answer is for nobody. */
    fun cancelStart() {
        val c = synchronized(this) { startGen++; startCall.also { startCall = null } }
        starting = false
        c?.cancel()
    }

    /** A join on its way is dropped (its screen was left): its lookups are cancelled, its answer for nobody. */
    fun cancelJoin() {
        joinGen++
        joinCancel()
        joinCancel = {}
    }

    // ---------- In a party ----------

    /** The host's command: everyone, this TV included, follows it when the relay sends it back. */
    /** The host's command: everyone, this TV included, follows it when the relay sends it back. While
     *  the room hasn't welcomed this TV (connecting, reconnecting) the latest one waits and goes then.
     *  [pick] carries match codes only, never a link or file name. */
    fun command(title: JSONObject, pick: JSONObject?, playing: Boolean, pos: Long, at: Long, open: Boolean = true, stall: Boolean = false,
                seq: Long? = null) {
        if (state?.host != true || state?.ended != null) return
        if (!open) startedTitle = null
        // ("started": this title has had its first start, so a TV opening it later doesn't wait for one.)
        val snap = JSONObject().put("title", title).put("playing", playing).put("pos", maxOf(0L, pos)).put("at", at).put("open", open)
            .put("started", open && startedTitle == title.optString("id"))
        pick?.let { snap.put("pick", it) }
        seq?.let { snap.put("seq", it) }
        // (The host's TV fell behind and holds everyone while it catches up: the others say so, not "paused".)
        if (stall) snap.put("stall", true)
        // (The host's timings: everyone follows these, whatever their own server says.)
        snap.put("jumpWait", inUse.jumpWaitMs).put("countdown", inUse.countdownMs)
        val cmd = JSONObject().put("t", "cmd").put("snap", snap)
        if (cmd.toString().toByteArray().size > MAX_MESSAGE) return
        // (Before the welcome it waits: the welcome sends it, unless the room has it. Never twice.)
        if (welcomed) send(cmd)
        // (Kept until the relay sends this very command back.)
        unconfirmedCmd = cmd
        unconfirmedAt = SystemClock.elapsedRealtime()
    }

    /** This TV's status for the others (its copy, ready, behind): sent only when it changed. Kept and
     *  sent on (re)connecting if the room hasn't welcomed this TV yet. */
    fun status(status: JSONObject) {
        // (No party, or it has ended: nothing to tell, and nothing kept for the next party.)
        if (state == null || state?.ended != null) return
        val text = status.toString()
        if (text == lastStatus || text.toByteArray().size > MAX_STATUS) return
        lastStatus = text
        // (Before the welcome it waits: the welcome says it.)
        if (welcomed) send(JSONObject().put("t", "status").put("status", status))
        // (The relay tells everyone else; this TV's own seat is updated here.)
        main.post {
            val s = state ?: return@post
            if (lastStatus != text || s.me.isNullOrEmpty()) return@post
            state = s.copy(members = s.members.map { if (it.id == s.me) it.copy(status = JSONObject(text)) else it })
            changed()
        }
    }

    /** This TV's copies of [title] for the room ([list]: PartyCheck.copies), from which the host's TV
     *  picks the party's version: sent only when they changed, and again after every welcome. */
    fun copies(title: String, list: org.json.JSONArray) {
        if (state == null || state?.ended != null) return
        val o = JSONObject().put("title", title).put("list", list)
        val text = o.toString()
        if (text == lastCopies || text.toByteArray().size > MAX_COPIES) return
        // (Sent again as more files come, but only when they changed (not their order), and at most
        // COPIES_PER_TITLE times a title: the relay counts every member's copies messages.)
        val set = title + "\n" + (0 until list.length()).map { list.optString(it) }.sorted().joinToString("\n")
        if (set == lastCopiesSet) return
        if (title != copiesTitle) { copiesTitle = title; copiesSent = 0 }
        if (copiesSent >= COPIES_PER_TITLE) return
        copiesSent++
        lastCopiesSet = set
        lastCopies = text
        if (welcomed) send(JSONObject().put("t", "copies").put("copies", o))
        main.post {
            val s = state ?: return@post
            if (lastCopies != text || s.me.isNullOrEmpty()) return@post
            state = s.copy(members = s.members.map { if (it.id == s.me) it.copy(copies = JSONObject(text)) else it })
            changed()
        }
    }

    /** Leaves the party (playback goes on). */
    fun leave() {
        if (state == null || state?.ended != null) return
        generation++
        // (Goes whenever there's a socket: its hello is always first, so the relay takes it in order.)
        sendLast(JSONObject().put("t", "leave"))
        finish("left")
    }

    /** Ends the party for everyone (the host only). */
    fun end() {
        if (state?.host != true) return leave()
        if (state?.ended != null) return
        generation++
        sendLast(JSONObject().put("t", "end"))
        finish("host")
    }

    /** Forgets an ended party (after its screen has said so). */
    fun forget() {
        room?.let { hostTokens().edit().remove(it.roomId).apply() }
        room = null
        state = null
        lastStatus = null
        lastCopies = null
        lastCopiesSet = null
        copiesTitle = null
        prefs().edit().remove(KEY_SAVED).apply()
        changed()
    }

    // ---------- The connection ----------

    private fun connect(r: Room) {
        lastTimings = r.timings
        // (Another room: the last one's clock doesn't count.)
        if (room?.roomId != r.roomId) {
            clockOffset = null
            clockRtt = Long.MAX_VALUE
            everWelcomed = r.welcomed
            // (A party that never lets this TV in (its relay down or unreachable) isn't waited on for half an
            // hour: given up on after a while, with its own reason.)
            if (!r.welcomed) main.postDelayed({
                if (room === r && !everWelcomed && state?.ended == null) finish("unreachable")
            }, inUse.joinGiveUpMs)
            limits = r.limits
            startedTitle = null
            // (What this TV said and commanded in the last party isn't for this one.)
            lastStatus = null
            lastCopies = null
            lastCopiesSet = null
            copiesTitle = null
            unconfirmedCmd = null
            welcomedAt = SystemClock.elapsedRealtime()
            lostAt = 0L
            fullsInRow = 0
        }
        room = r
        save(r)
        // (Reconnecting keeps what's known of the room, members and the latest command, meanwhile.)
        state = state?.takeIf { attempt > 0 && it.code == r.code && it.ended == null }?.copy(link = Link.RECONNECTING)
            ?: State(code = r.code, host = r.hostToken != null, link = Link.CONNECTING)
        changed()
        // A reconnect opens the room at once (its clock is known); a first connect asks the relay's
        // clock first (a few quick asks). A clock that didn't come is asked again on reconnects.
        // (A reconnect also asks again, quietly: a network change can make the old answer wrong.)
        if (clockOffset != null) {
            open(r)
            background { measureClock(r.relay)?.let { m -> main.post { if (room === r) takeClock(m, fresh = true) } } }
            return
        }
        background {
            val m = measureClock(r.relay)
            main.post {
                if (room !== r || socket != null) return@post
                m?.let { takeClock(it, fresh = false) }
                open(r)
            }
        }
    }

    /** A clock measurement: kept if it's the first, fresher (a reconnect) and not much slower, or a faster
     *  one. A slow one is asked again a few times for a better one. */
    private fun takeClock(m: PartyClock.Measure, fresh: Boolean, retries: Boolean = true) {
        val better = clockOffset == null || m.rttMs <= clockRtt || (fresh && m.rttMs <= maxOf(clockRtt * 2, GOOD_RTT_MS))
        if (better) {
            clockOffset = m.offset
            clockRtt = m.rttMs
            changed()
        }
        // (A few more asks after a slow one; the asks themselves don't start new rounds.)
        if (retries) room?.let { if (clockRtt > GOOD_RTT_MS) retryClock(it, tries = 3) }
    }

    private fun open(r: Room) {
        val wsUrl = roomSocket(r)
        welcomed = false
        val ws = http.newWebSocket(Request.Builder().url(wsUrl).build(), object : WebSocketListener() {

            override fun onMessage(ws: WebSocket, text: String) {
                main.post { if (socket === ws) receive(text) }
            }

            override fun onClosing(ws: WebSocket, code: Int, reason: String) {
                // (The relay closed it: answered at once, and handled now, not at the next ping.)
                ws.close(1000, null)
                main.post { if (socket === ws) dropped(null) }
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                main.post { if (socket === ws) dropped(null) }
            }

            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                val status = response?.code
                main.post { if (socket === ws) dropped(status) }
            }
        })
        // The hello is queued at once, so it always goes first: anything sent after it (a status, a
        // command, leave or end) is taken by the relay in order, even before the welcome.
        ws.send(hello(r).toString())
        socket = ws
        schedulePing()
        // (No clock from the first asks: asked again, quietly, until it comes; the party waits for it.)
        if (clockOffset == null) retryClock(r, tries = Int.MAX_VALUE)
    }

    /** Asks the relay's clock again in a while: until there's one ([tries] unlimited), or a few times for a
     *  faster answer. Only one of these runs at a time. */
    private fun retryClock(r: Room, tries: Int) {
        if (clockRetryFor === r || tries <= 0) return
        clockRetryFor = r
        main.postDelayed({
            if (clockRetryFor === r) clockRetryFor = null
            if (room !== r || (clockOffset != null && clockRtt <= GOOD_RTT_MS)) return@postDelayed
            background {
                val m = measureClock(r.relay)
                main.post {
                    if (room !== r) return@post
                    if (m != null) takeClock(m, fresh = false, retries = false)
                    if (clockOffset == null) retryClock(r, Int.MAX_VALUE)
                    else if (clockRtt > GOOD_RTT_MS && tries > 1) retryClock(r, tries - 1)
                }
            }
        }, if (clockOffset == null) 5_000 else 20_000)
    }

    /** Asks the relay's clock again in [CLOCK_AGAIN_MS], quietly, while this TV is still in room [r]:
     *  a closer answer replaces the clock (TV clocks drift apart over a long film). One at a time. */
    private var clockAgainFor: Room? = null
    private fun clockAgainLater(r: Room) {
        if (clockAgainFor === r) return
        clockAgainFor = r
        main.postDelayed({
            if (clockAgainFor === r) clockAgainFor = null
            if (room !== r || state?.ended != null) return@postDelayed
            background {
                val m = measureClock(r.relay)
                main.post {
                    if (room !== r) return@post
                    // (As a reconnect's fresh answer: taken unless much slower than the one in use.)
                    m?.let { takeClock(it, fresh = true, retries = false) }
                    clockAgainLater(r)
                }
            }
        }, CLOCK_AGAIN_MS)
    }

    private fun receive(text: String) {
        heardAt = SystemClock.elapsedRealtime()
        val m = runCatching { JSONObject(text) }.getOrNull() ?: return
        val s = state ?: return
        when (m.optString("t")) {
            "welcome" -> {
                attempt = 0
                welcomed = true
                // (Kept with the saved party: rejoined after an app restart, it's not a first join.)
                if (!everWelcomed) { everWelcomed = true; room?.let(::save) }
                // (The room's limits: kept with the saved party too.)
                limitsOf(m.optJSONObject("limits"))?.let { if (it != limits) { limits = it; room?.let(::save) } }
                room?.let { clockAgainLater(it) }
                welcomedAt = SystemClock.elapsedRealtime()
                lostAt = 0L
                fullsInRow = 0
                if (unconfirmedCmd != null && SystemClock.elapsedRealtime() - unconfirmedAt > CMD_STALE_MS) {
                    unconfirmedCmd = null
                    droppedCmds++
                }
                state = s.copy(link = Link.CONNECTED, me = m.optString("you"), host = m.optBoolean("host"),
                    members = members(m.optJSONArray("members")),
                    snap = snapOf(m.optLong("n"), m.optJSONObject("snap"))?.takeIf { it.n > (s.snap?.n ?: 0) } ?: s.snap)
                state = state!!.copy(hostHere = state!!.members.any { it.host && it.here })
                // (This TV's own seat: what it last said, which the relay may not have yet.)
                lastStatus?.let { ls -> state = state!!.copy(members = state!!.members.map { if (it.id == state!!.me) it.copy(status = JSONObject(ls)) else it }) }
                lastCopies?.let { lc -> state = state!!.copy(members = state!!.members.map { if (it.id == state!!.me) it.copy(copies = JSONObject(lc)) else it }) }
                // (Said again after every reconnect: the room may have dropped it while away. A host
                // command made meanwhile goes now.)
                lastStatus?.let { send(JSONObject().put("t", "status").put("status", JSONObject(it))) }
                lastCopies?.let { send(JSONObject().put("t", "copies").put("copies", JSONObject(it))) }
                // (A command that never came back, sent on a link that had quietly died or made while
                // reconnecting, goes now; unless the room already has it.)
                val latest = state!!.snap
                unconfirmedCmd?.let { cmd -> if (state!!.host && !sameSnap(cmd.optJSONObject("snap"), latest)) send(cmd) else unconfirmedCmd = null }
            }
            "snap" -> snapOf(m.optLong("n"), m.optJSONObject("snap"))?.let { snap ->
                // (The relay sends the host's own command back: that one arrived. An older one's echo
                // doesn't count for a newer one still on its way.)
                if (sameSnap(unconfirmedCmd?.optJSONObject("snap"), snap)) unconfirmedCmd = null
                if (snap.n > (s.snap?.n ?: 0)) state = s.copy(snap = snap)
            }
            "joined" -> m.optJSONObject("member")?.let { j ->
                val member = memberOf(j)
                state = s.copy(members = s.members.filter { it.id != member.id } + member)
            }
            "status" -> state = s.copy(members = s.members.map {
                if (it.id == m.optString("id")) it.copy(status = m.optJSONObject("status")) else it
            })
            "copies" -> state = s.copy(members = s.members.map {
                if (it.id == m.optString("id")) it.copy(copies = m.optJSONObject("copies")) else it
            })
            "away" -> state = s.copy(members = s.members.map { if (it.id == m.optString("id")) it.copy(here = false) else it })
            "left" -> state = s.copy(members = s.members.filter { it.id != m.optString("id") })
            "host" -> state = s.copy(hostHere = m.optBoolean("here"))
            "ended" -> return finish(m.optString("reason").ifEmpty { "host" })
            "error" -> {
                // (Before the welcome, the room refused this TV (full, or its hello): the party is over
                // for it. After, an error is about one message, which is dropped.)
                val code = m.optString("code")
                if (!welcomed && (code == "bad" || (code == "full" && !everWelcomed))) return finish(code)
                // (Let go by the room while away, and it's full now: after a few tries, over for this TV.)
                if (!welcomed && code == "full" && ++fullsInRow >= MAX_FULL) return finish("full")
                return
            }
            else -> return  // (A type this app doesn't know yet.)
        }
        changed()
    }

    /** The connection went: tried again, a little later each time, unless the room is gone. */
    private fun dropped(httpStatus: Int?) {
        socket = null
        main.removeCallbacks(ping)
        val r = room ?: return
        if (state?.ended != null) return
        // (The relay doesn't know the room: it ended, or the relay restarted.)
        if (httpStatus == 404) return finish("gone")
        // (Past the party's longest life, or away longer than the room keeps anyone: it's over for this
        // TV, whatever the relay's address now answers.)
        // (Away counts from when the link was lost; before any welcome, from the connect.)
        val now = SystemClock.elapsedRealtime()
        if (lostAt == 0L) lostAt = if (everWelcomed) now else welcomedAt
        val life = if (LiveParty.isLive(state?.snap?.title)) limits.liveLifeMs else limits.lifeMs
        if (System.currentTimeMillis() - r.since > life || now - lostAt > limits.awayMs) return finish("gone")
        state = state?.copy(link = Link.RECONNECTING)
        changed()
        attempt++
        val wait = minOf(15_000L, 1_000L shl minOf(attempt - 1, 4))
        main.postDelayed({ if (room === r && socket == null) connect(r) }, wait)
    }

    private fun finish(reason: String) {
        val ws = socket
        socket = null
        main.removeCallbacks(ping)
        ws?.close(1000, "bye")
        room?.let { hostTokens().edit().remove(it.roomId).apply() }
        room = null
        unconfirmedCmd = null
        lastStatus = null
        lastCopies = null
        lastCopiesSet = null
        copiesTitle = null
        attempt = 0
        startedTitle = null
        prefs().edit().remove(KEY_SAVED).apply()
        state = state?.copy(ended = reason, link = Link.CONNECTED)
        changed()
    }

    /** Leaving one party to start or join another: no "ended" for the screen. A party this TV hosts
     *  is ended, not left without a host. */
    private fun leaveQuietly() {
        val r = room ?: return
        sendLast(JSONObject().put("t", if (state?.host == true) "end" else "leave"))
        socket?.close(1000, "bye")
        socket = null
        main.removeCallbacks(ping)
        hostTokens().edit().remove(r.roomId).apply()
        room = null
        attempt = 0
        lastStatus = null
        lastCopies = null
        lastCopiesSet = null
        copiesTitle = null
        unconfirmedCmd = null
    }

    private fun send(message: JSONObject) {
        socket?.send(message.toString())
    }

    /** A last word (leave, end) that must reach the room even with no socket right now (reconnecting):
     *  a short connection of its own says hello, then it, then closes. */
    private fun sendLast(message: JSONObject) {
        socket?.let { send(message) }
        // (An end must reach the room, or the others wait half an hour on a host who's gone: on short
        // connections of its own until the relay has it.)
        if (message.optString("t") == "end") { room?.let { deliverEnd(it, message) }; return }
        // (A link quiet for longer than a ping may have died unnoticed: said on a short one too; the relay
        // takes a second leave or end as nothing.)
        if (socket != null && SystemClock.elapsedRealtime() - heardAt < PING_MS + 5_000) return
        sayOnce(room ?: return, message)
    }

    /** [message] on a short connection of its own to room [r]: hello, it, then closed. */
    private fun sayOnce(r: Room, message: JSONObject) {
        val ws = http.newWebSocket(Request.Builder().url(roomSocket(r)).build(), object : WebSocketListener() {})
        ws.send(hello(r).toString())
        ws.send(message.toString())
        ws.close(1000, "bye")
    }

    /** An end on a short connection of its own (hello, then the end): tried again, quietly and a little
     *  later each time, until the relay has it (it says "ended", or doesn't know the room: 404), for at most
     *  [END_TRY_MS]. Kept in memory only, with the host token it needs (the saved one is gone by then). */
    private fun deliverEnd(r: Room, message: JSONObject, since: Long = SystemClock.elapsedRealtime(), tries: Int = 0) {
        var settled = false
        lateinit var ws: WebSocket
        // (On the main thread: the outcome once, then again later unless the relay has it.)
        fun outcome(done: Boolean) {
            if (settled) return
            settled = true
            ws.cancel()
            if (done || SystemClock.elapsedRealtime() - since > END_TRY_MS) return
            main.postDelayed({ deliverEnd(r, message, since, tries + 1) }, minOf(30_000L, 1_000L shl minOf(tries, 5)))
        }
        ws = http.newWebSocket(Request.Builder().url(roomSocket(r)).build(),
            object : WebSocketListener() {
                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (runCatching { JSONObject(text).optString("t") }.getOrNull() == "ended") main.post { outcome(true) }
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { main.post { outcome(false) } }
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { main.post { outcome(false) } }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    val gone = response?.code == 404
                    main.post { outcome(gone) }
                }
            })
        ws.send(hello(r).toString())
        ws.send(message.toString())
        // (No answer at all: given up on, and tried again.)
        main.postDelayed({ outcome(false) }, 20_000)
    }

    /** The room's socket address: wss for an https relay, ws for a home (http) one. */
    private fun roomSocket(r: Room): String =
        (if (r.relay.startsWith("http://")) "ws://" + r.relay.removePrefix("http://") else "wss://" + r.relay.removePrefix("https://")) +
            "/v1/rooms/${r.roomId}"

    private fun hello(r: Room): JSONObject {
        val hello = JSONObject().put("t", "hello").put("proto", 1).put("client", "androidtv/${BuildConfig.VERSION_NAME}")
            .put("session", session).put("name", displayName())
            .put("avatar", Profiles.current()?.let { Avatars.of(it.avatar, it.id).key })
        r.hostToken?.let { hello.put("hostToken", it) }
        return hello
    }

    /** Whether a command's snapshot is the one the room holds (as the relay sends it back). */
    private fun sameSnap(sent: JSONObject?, snap: Snap?): Boolean {
        if (sent == null || snap == null) return false
        return sent.optLong("pos") == snap.pos && sent.optLong("at") == snap.at && sent.optBoolean("playing") == snap.playing
            && sent.optJSONObject("title")?.optString("id") == snap.title.optString("id")
            && sent.optBoolean("open", true) == snap.open && sent.optJSONObject("pick")?.toString() == snap.pick?.toString()
            && (if (sent.has("seq")) sent.optLong("seq") else null) == snap.seq
    }

    private val ping = object : Runnable {
        override fun run() {
            socket?.send(PING)
            main.postDelayed(this, PING_MS)
        }
    }

    private fun schedulePing() {
        main.removeCallbacks(ping)
        main.postDelayed(ping, PING_MS)
    }

    // ---------- The relay's clock ----------

    /** The relay's clock against this TV's steady clock: five quick asks, the fastest kept (its
     *  answer is the least delayed). Runs on a background thread. Null if none came back. */
    private fun measureClock(relay: String): PartyClock.Measure? {
        val samples = (1..5).mapNotNull {
            runCatching {
                val sent = SystemClock.elapsedRealtime()
                val now = http.newCall(Request.Builder().url("$relay/v1/time").build()).execute().use { r ->
                    check(r.isSuccessful)
                    JSONObject(r.body!!.string()).getLong("now")
                }
                PartyClock.Sample(sent, now, SystemClock.elapsedRealtime())
            }.getOrNull()
        }
        return PartyClock.measure(samples)
    }

    // ---------- Reading messages ----------

    private fun members(a: org.json.JSONArray?): List<Member> =
        if (a == null) emptyList() else (0 until a.length()).mapNotNull { a.optJSONObject(it)?.let(::memberOf) }

    private fun memberOf(o: JSONObject) =
        Member(o.optString("id"), shortName(o.optString("name")), o.optBoolean("host"), o.optBoolean("here", true), o.optJSONObject("status"),
            o.optString("avatar").takeIf { it.isNotEmpty() && it != "null" }, o.optJSONObject("copies"))

    /** The welcome's limits; null if it has none that make sense. */
    private fun limitsOf(o: JSONObject?): Limits? {
        if (o == null) return null
        val l = Limits(o.optInt("maxPeople"), o.optLong("lifeMs"), o.optLong("awayMs"), o.optLong("liveLifeMs"))
        return l.takeIf { it.maxPeople > 0 && it.lifeMs > 0 && it.awayMs > 0 && it.liveLifeMs > 0 }
    }

    private fun snapOf(n: Long, o: JSONObject?): Snap? {
        if (o == null || n <= 0) return null
        val title = o.optJSONObject("title") ?: return null
        // (The host's timings are part of every command.)
        val jumpWait = o.optLong("jumpWait").takeIf { it > 0 } ?: return null
        val countdown = o.optLong("countdown").takeIf { it > 0 } ?: return null
        return Snap(n, title, o.optJSONObject("pick"), o.optBoolean("playing"), o.optLong("pos"), o.optLong("at"), o.optBoolean("open", true), o.optBoolean("started"),
            o.optBoolean("stall"), jumpWait, countdown, if (o.has("seq")) o.optLong("seq") else null)
    }

    // ---------- Kept on this TV ----------

    private fun prefs() = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun hostTokens() = appContext.getSharedPreferences("$PREFS.hosts", Context.MODE_PRIVATE)
    private fun hostTokenFor(roomId: String): String? = hostTokens().getString(roomId, null)

    private fun save(r: Room) {
        r.hostToken?.let { hostTokens().edit().putString(r.roomId, it).apply() }
        prefs().edit().putString(KEY_SAVED, JSONObject().put("relay", r.relay).put("roomId", r.roomId)
            .put("code", r.code).put("host", r.hostToken != null).put("since", r.since).put("welcomed", everWelcomed)
            .put("limits", JSONObject().put("maxPeople", limits.maxPeople).put("lifeMs", limits.lifeMs).put("awayMs", limits.awayMs)
                .put("liveLifeMs", limits.liveLifeMs))
            .put("timings", r.timings.let { t -> JSONObject().put("countdownMs", t.countdownMs).put("jumpWaitMs", t.jumpWaitMs)
                .put("stallWaitMs", t.stallWaitMs).put("behindMs", t.behindMs).put("joinGiveUpMs", t.joinGiveUpMs)
                .put("goodMatchMs", t.goodMatchMs) })
            .toString()).apply()
    }

    private fun saved(): Room? = runCatching {
        val o = JSONObject(prefs().getString(KEY_SAVED, null) ?: return null)
        val roomId = o.getString("roomId")
        val t = o.getJSONObject("timings")
        fun ms(name: String) = t.getLong(name).also { require(it > 0) }
        // (Its relay as kept: checked again, as the profile list's are.)
        val relay = o.getString("relay").takeIf { PartyAddress.home(it) != null } ?: return null
        Room(relay, roomId, o.getString("code"), hostTokenFor(roomId), o.getLong("since"),
            Timings(ms("countdownMs"), ms("jumpWaitMs"), ms("stallWaitMs"), ms("behindMs"), ms("joinGiveUpMs"), ms("goodMatchMs")),
            o.optBoolean("welcomed"), limitsOf(o.optJSONObject("limits")) ?: Limits())
    }.getOrNull()

    private fun displayName(): String = Profiles.current()?.name?.take(40)?.ifBlank { null } ?: "Guest"

    private fun changed() = watchers.toList().forEach { it() }

    private fun background(work: () -> Unit) = Thread(work, "party").start()

    private fun randomId(length: Int): String {
        val chars = "abcdefghijklmnopqrstuvwxyz0123456789"
        val random = SecureRandom()
        return String(CharArray(length) { chars[random.nextInt(chars.length)] })
    }
}

/** A person's name as the screens show it (seats, notes, "Start without …"): at most [NAME_SHOWN]
 *  letters, else cut with "…", so a 40-letter name never breaks a line or a button. */
fun shortName(name: String): String {
    val t = name.trim()
    if (t.codePointCount(0, t.length) <= NAME_SHOWN) return t
    return t.substring(0, t.offsetByCodePoints(0, NAME_SHOWN - 1)).trimEnd() + "…"
}
const val NAME_SHOWN = 14

/** The relay's clock from a few round trips (pure, for tests). */
object PartyClock {
    /** One ask: sent at [sent], the relay said [relayNow], the answer came at [received] (TV steady clock). */
    data class Sample(val sent: Long, val relayNow: Long, val received: Long)

    /** The clock and how good it is: the offset, and the round trip it came from. */
    data class Measure(val offset: Long, val rttMs: Long)

    fun measure(samples: List<Sample>): Measure? {
        val best = samples.filter { it.received >= it.sent }.minByOrNull { it.received - it.sent } ?: return null
        return Measure(offset(samples)!!, best.received - best.sent)
    }

    /** relay time minus TV steady time, from the fastest round trip (the relay's "now" taken as the
     *  middle of it); null with no samples. */
    fun offset(samples: List<Sample>): Long? {
        val best = samples.filter { it.received >= it.sent }.minByOrNull { it.received - it.sent } ?: return null
        return best.relayNow - (best.sent + (best.received - best.sent) / 2)
    }
}

/** The TV's safety check of a party relay's address (API.md, Watch parties, "What the TV checks"): the
 *  server sends each in its one form, so only the safety part is checked here (pure, for tests). */
object PartyAddress {
    private val WHOLE = Regex("""(https|http)://([A-Za-z0-9.\-]+|\[[0-9A-Fa-f:]+])(?::([1-9][0-9]{0,4}))?""")
    private val IPV4 = Regex("""(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})""")
    private val LABEL = Regex("""[A-Za-z0-9-]+""")

    /** Whether [url] is a home relay (http on a home network address: true) or a public one (https with a
     *  name: false); null when it fails the check (left out). */
    fun home(url: String): Boolean? {
        val m = WHOLE.matchEntire(url) ?: return null
        val (scheme, host, port) = m.destructured
        if (port.isNotEmpty() && port.toInt() !in 1..65535) return null
        return if (scheme == "http") (homeIpv4(host) || homeIpv6(host)).takeIf { it } else publicName(host).takeIf { it }?.let { false }
    }

    /** Four plain numbers (0-255, no leading zeros) in 10/8, 172.16/12 or 192.168/16. */
    private fun homeIpv4(host: String): Boolean {
        val n = IPV4.matchEntire(host)?.groupValues?.drop(1)?.map { it.toInt() } ?: return false
        if (n.any { it > 255 }) return false
        return n[0] == 10 || (n[0] == 172 && n[1] in 16..31) || (n[0] == 192 && n[1] == 168)
    }

    /** A bracketed IPv6 address in fd00::/8. */
    private fun homeIpv6(host: String): Boolean {
        if (!host.startsWith("[") || !host.endsWith("]")) return false
        val a = host.substring(1, host.length - 1).lowercase()
        val halves = a.split("::")
        if (halves.size > 2) return false
        val groups = halves.map { h -> if (h.isEmpty()) emptyList() else h.split(":") }
        val all = groups.flatten()
        if (all.any { it.isEmpty() || it.length > 4 }) return false
        if (if (halves.size == 2) all.size > 7 else all.size != 8) return false
        // (The first group, written out, starts with fd: a "::" first is 0.)
        val first = groups[0].firstOrNull() ?: return false
        return first.padStart(4, '0').startsWith("fd")
    }

    /** A name with a dot, whose last part starts with a letter, not a home-only name. */
    private fun publicName(host: String): Boolean {
        val h = host.lowercase()
        val labels = h.split(".")
        if (labels.size < 2 || labels.any { !LABEL.matches(it) }) return false
        if (!labels.last()[0].isLetter()) return false
        return h != "localhost" && !h.endsWith(".localhost") && !h.endsWith(".local") && !h.endsWith(".lan")
    }
}

/** The server's and the relays' answers when starting and joining a party, read (pure, for tests). */
object PartyAnswers {
    /** A ticket from this TV's server: the room is started on [relay] with it. */
    data class Ticket(val ticket: String, val expiresAt: Long, val relay: Party.Relay)

    /** A room the relay made: its id, its code, and the host's token. */
    data class Made(val roomId: String, val code: String, val hostToken: String)

    private val ROOM_ID = Regex("[0-9a-f]{32}")
    private val CODE = Regex("[0-9]{6}")

    private fun errorOf(body: String): String? = runCatching { JSONObject(body).getString("error") }.getOrNull()

    /** The server's ticket answer; null when it isn't one (or its relay fails the TV's check). */
    fun ticketOf(body: String): Ticket? = runCatching {
        val o = JSONObject(body)
        val ticket = o.getString("ticket").takeIf { it.isNotBlank() && it.none { c -> c.isWhitespace() || c.code < 0x21 || c.code > 0x7e } }
            ?: return null
        val relay = Profiles.relayOf(o.getJSONObject("relay")) ?: return null
        Ticket(ticket, o.optLong("expiresAt"), relay)
    }.getOrNull()

    /** Why the server gave no ticket. */
    fun ticketProblem(status: Int, body: String): Party.Problem = when {
        // (Checked before any other 503: this one doesn't pass by itself.)
        errorOf(body) == "not_setup" -> Party.Problem.NO_PARTIES
        status == 429 -> Party.Problem.TOO_MANY
        status == 503 -> Party.Problem.BUSY
        else -> Party.Problem.SERVER
    }

    /** The relay's new room; null when the answer isn't one. */
    fun roomOf(body: String): Made? = runCatching {
        val o = JSONObject(body)
        val roomId = o.getString("roomId").takeIf { ROOM_ID.matches(it) } ?: return null
        val code = o.getString("code").takeIf { CODE.matches(it) } ?: return null
        val token = o.getString("hostToken").takeIf { it.isNotBlank() } ?: return null
        Made(roomId, code, token)
    }.getOrNull()

    /** Why the relay made no room. */
    fun roomProblem(status: Int, body: String): Party.Problem = when (errorOf(body)) {
        // (The relay makes no rooms: its setup, not this server's.)
        "not_setup" -> Party.Problem.SERVER
        "too_many" -> Party.Problem.TOO_MANY
        "busy" -> Party.Problem.BUSY
        // (A ticket refused (a clock off, or the setup's ids not matching), a bad setting, something unexpected.)
        "ticket", "ticket_time", "settings", "failed" -> Party.Problem.SERVER
        // (Not the relay's words: a tunnel or proxy in front of a relay that isn't answering.)
        null -> if (status >= 500) Party.Problem.UNREACHABLE else if (status == 429) Party.Problem.TOO_MANY else Party.Problem.SERVER
        else -> if (status == 429) Party.Problem.TOO_MANY else if (status == 503) Party.Problem.BUSY else Party.Problem.SERVER
    }

    /** One relay's answer to a code. */
    sealed class Lookup {
        data class Found(val roomId: String) : Lookup()
        /** Not there (or an answer that isn't a room: ignored). */
        object NotFound : Lookup()
        /** Too many wrong codes from here. */
        object TooMany : Lookup()
        /** The relay is strict now (too many wrong codes from everyone). */
        object Busy : Lookup()
        /** The relay answered with an error of its own. */
        object Failed : Lookup()
        /** No answer (in time), or not the relay's own (a tunnel's error page). */
        object NoAnswer : Lookup()
    }

    fun lookupOf(status: Int, body: String): Lookup {
        val error = errorOf(body)
        return when {
            status == 200 -> runCatching { JSONObject(body).getString("roomId") }.getOrNull()
                ?.takeIf { ROOM_ID.matches(it) }?.let { Lookup.Found(it) } ?: Lookup.NotFound
            status == 404 -> Lookup.NotFound
            status == 429 -> if (error == "busy") Lookup.Busy else Lookup.TooMany
            error == null && status >= 500 -> Lookup.NoAnswer
            else -> Lookup.Failed
        }
    }

    sealed class Decision {
        /** Join the room [roomId] on relay [index]. */
        data class Join(val index: Int, val roomId: String) : Decision()
        /** Not every relay has answered, and none has the code yet. */
        object Wait : Decision()
        /** Nowhere: why ([problem] null: no relay answered, the TV's own connection says why). */
        data class Fail(val problem: Party.Problem?) : Decision()
    }

    /** What to do with the answers [arrived] so far (relay index, answer; in the order they came) from
     *  [total] relays: the first that has the room is joined. */
    fun decide(arrived: List<Pair<Int, Lookup>>, total: Int): Decision {
        arrived.firstOrNull { it.second is Lookup.Found }?.let { (i, l) -> return Decision.Join(i, (l as Lookup.Found).roomId) }
        if (arrived.size < total) return Decision.Wait
        val all = arrived.map { it.second }
        return Decision.Fail(when {
            Lookup.TooMany in all -> Party.Problem.WRONG_CODES
            Lookup.Busy in all -> Party.Problem.BUSY
            all.all { it == Lookup.NoAnswer } -> null
            Lookup.Failed in all -> Party.Problem.SERVER
            // (Not on the relays that answered, the rest silent: most often the host's relay has moved (a quick
            // tunnel started again), which the not-found words help with.)
            else -> Party.Problem.NOT_FOUND
        })
    }
}
