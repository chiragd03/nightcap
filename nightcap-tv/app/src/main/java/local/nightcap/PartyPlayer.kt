package local.nightcap

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import org.json.JSONObject

/**
 * The player in a watch party: follows the room's timeline (PartySync's rules) through a few controls
 * the player gives it ([Controls]), and turns the viewer's own play, pause and jumps into the party's.
 *
 * Every (re)open of the film in a party: muted, from the party's spot, and paused on its first picture
 * (tested on a TV: a paused open shows black). From there: a party already playing is joined at a
 * moment planned just ahead (in place, then played exactly then); otherwise the timeline decides as it
 * goes: play at the host's time, a little faster or slower, a jump, or a note that a member is behind.
 * Nothing is done to the player while a file is being opened or swapped ([opening] until [firstPicture]).
 */
class PartyPlayer(private val controls: Controls) {
    interface Controls {
        fun timeMs(): Long
        fun lengthMs(): Long
        fun isPlaying(): Boolean
        /** The player is refilling its buffer (stalled), not playing on. */
        fun buffering(): Boolean
        fun play()
        fun pause()
        fun seekTo(ms: Long)
        fun setRate(rate: Float)
        fun setMuted(muted: Boolean)
        fun note(text: String)
        /** The title playing, as the party names it: {kind: "vod", id: "tt…" or "tt…:s:e"}. */
        fun title(): JSONObject
        /** (A member) the host moved the party to another title: this player closes (the party room
         *  opens the new one). */
        fun otherTitle()
    }

    /** A command as the timeline reads it (the room's, or the host's own not yet back from the relay). */
    private data class Cmd(val playing: Boolean, val pos: Long, val at: Long, val titleId: String, val n: Long, val stall: Boolean = false,
                           /** The host's jump wait (ms): everyone lands a jump this far ahead. */
                           val jumpWait: Long = Party.inUse.jumpWaitMs)

    private val handler = Handler(Looper.getMainLooper())
    /** A file is open and paused on (or past) its first picture: the timeline may act on the player. */
    private var ready = false
    /** Paused by this TV for the party (on a first picture, or before a timed start), not by the viewer. */
    private var held = false
    private var readySince = 0L
    private var openSerial = 0
    private var settleUntil = 0L
    private val gaps = ArrayList<Long>()
    private var rate = 1f
    private var behindSaid = 0L
    /** The timed start planned (its command and moment), so it's planned once. */
    private var planned: String? = null
    /** Bumped by every plan: an older plan's play, still waiting, is dropped (only the newest plays). */
    private var planSerial = 0
    /** The host's own jump (its command, as [planned] keys it): its player has moved itself there. */
    private var ownJump: String? = null
    /** How long the last plan holds the picture (ms), and whether it's lining a playing film up again (a
     *  correction, an audio switch, a big nudge) rather than a start. */
    private var planWait = 0L
    private var liningUp = false
    /** A small nudge being made by speed: kept on until the picture is within [NUDGE_DONE_MS] of its spot. */
    private var nudging = false
    private var filmEnded = false
    /** Pauses this TV made itself (held, timed starts): the player shows no controls for them. */
    private var quietPauses = 0
    /** The host's own last command until the relay sends it back (acted on meanwhile). */
    private var mine: Cmd? = null
    /** A member who paused for themselves: the party plays on without them until they play again. */
    var pausedByMe = false
        private set
    /** Whether Catch up has anything to do: paused for themselves, at their own pace, or fallen behind. */
    val canCatchUp get() = !host && (pausedByMe || ownPaceMs != null || behindSaid > 0)
    /** A member watching at their own pace, this far behind the party (ms); null: in step. */
    var ownPaceMs: Long? = null
        private set
    /** The member's nudge (ms; positive = later in the film). */
    var nudgeMs = 0L
        private set
    private var gone = false
    /** The player closed (Home, Back, another app): the room is told this TV isn't watching the film. */
    private var left = false
    private val watcher = { onParty() }
    /** This TV's copy for the room (PartyMatch.Copy's word); said when it changes. */
    var copy: String? = null
        set(value) { if (field != value) { field = value; say() } }

    val host get() = Party.state?.host == true
    val inParty get() = !gone && Party.state?.let { it.ended == null } == true

    /** The title this player plays. */
    fun titleId(): String = controls.title().optString("id")

    /** Whether [m] watches this film with the party: the host, this TV, or one that says it's ready for it. */
    fun watching(m: Party.Member, st: Party.State): Boolean = m.here && (m.host || m.id == st.me ||
        m.status?.let { it.optString("title") == titleId() && it.optBoolean("ready") } == true)

    fun begin() {
        Party.watch(watcher)
        // (Until a file opens, the copy the room's check found for this title: the others keep seeing it.)
        if (copy == null) copy = Party.state?.let { st -> st.members.firstOrNull { it.id == st.me }?.status }
            ?.takeIf { it.optString("title") == controls.title().optString("id") }
            ?.optString("copy")?.takeIf { it.isNotEmpty() && it != "checking" }
        // (Not ready for this title yet: a status left from the last one must not start it.)
        say()
        handler.postDelayed(check, PartySync.CHECK_MS)
    }

    /** The party is over for this player (it ended, or the player closed): the film plays on alone. */
    fun end(closing: Boolean = false, takeBack: Boolean = true) {
        if (gone) return
        val wasHeldForStart = ready && held && !pausedByMe && cmd()?.playing == true
        // (The host's player closing before this title's first start, or during its 3-2-1: back to
        // "picked", so the others' players don't wait on a still picture, or start without the host.)
        val title = controls.title().optString("id")
        val c = cmd()
        val counting = !begun && c != null && c.titleId == title && c.playing && (Party.relayNow() ?: Long.MAX_VALUE) < c.at
        val snap = Party.state?.snap
        if (closing && takeBack && host && inParty && (Party.startedTitle != title || counting) &&
            snap != null && snap.open && snap.title.optString("id") == title) {
            Party.command(snap.title, snap.pick, false, if (counting) c!!.pos else snap.pos, Party.relayNow() ?: 0, open = false)
        }
        ready = false
        left = closing
        say()
        gone = true
        Party.unwatch(watcher)
        handler.removeCallbacksAndMessages(null)
        if (closing) return
        controls.setMuted(false)
        if (rate != 1f) controls.setRate(1f)
        // (Held by the party for a start, not paused by the viewer or the host: it carries on.)
        if (wasHeldForStart) controls.play()
    }

    /** Where to open the film: the party's spot for this title now, or null (the player's own start). */
    fun openAt(): Long? {
        // (Paused for themselves: their own place, not the party's.)
        if (pausedByMe) return null
        val c = cmd() ?: return null
        if (c.titleId != controls.title().optString("id")) return null
        val now = Party.relayNow() ?: return c.pos
        return target(c, now + OPEN_LEAD_MS)
    }

    /** A file is being opened or swapped (a failover, a reconnect, renewed links): hands off until its
     *  first picture; muted until then. */
    fun opening() {
        if (!inParty) return
        ready = false
        held = false
        planned = null
        liningUp = false
        nudging = false
        openSerial++
        controls.setMuted(true)
        say()
    }

    /** The film's first picture is up: paused there, sound back, then the timeline. */
    fun firstPicture() {
        if (!inParty) return controls.setMuted(false)
        quietPauses++
        controls.pause()
        held = true
        ready = true
        readySince = SystemClock.elapsedRealtime()
        val serial = openSerial
        handler.postDelayed({ if (openSerial == serial) controls.setMuted(false) }, UNMUTE_AFTER_MS)
        gaps.clear()
        planned = null
        say()
        // A party already playing: joined at a moment just ahead, in place by then.
        val c = cmd()
        val now = Party.relayNow()
        if (c != null && now != null && c.playing && !pausedByMe && c.titleId == controls.title().optString("id")) {
            planStart(c, maxOf(now + START_LEAD_MS, c.at))
        } else {
            handler.removeCallbacks(check)
            handler.post(check)
        }
    }

    /** A jump the player made itself (an audio-track fix): settle again. */
    fun jumped() {
        settleUntil = SystemClock.elapsedRealtime() + PartySync.SETTLE_MS
        gaps.clear()
    }

    /** The film reached its end: nothing more to follow (the host picks what's next). */
    fun ended() {
        filmEnded = true
        handler.removeCallbacks(check)
    }

    /** The player's Playing event: any pause still counted as the party's own isn't coming. */
    fun onPlaying() { quietPauses = 0 }

    /** The player's Paused event: true if this TV made that pause itself (no controls for it). */
    fun takeQuietPause(): Boolean = (quietPauses > 0).also { if (it) quietPauses-- }

    // ---------- The viewer's own keys ----------

    /** OK / play-pause: [play] true for ▶, false for ❚❚, null to toggle. The host's goes to the
     *  party; a member's pause is for them alone. */
    fun togglePause(play: Boolean? = null) {
        val now = Party.relayNow() ?: return controls.note("Connecting to the party…")
        if (host) {
            val c = cmd()
            // (Holding everyone while this TV catches up, its own film plays on: OK is a pause, the host's own.)
            val playing = if (stallParty != null) true else c?.playing ?: controls.isPlaying()
            val wantPlay = play ?: !playing
            if (wantPlay == playing && c != null) return
            stallParty = null
            val pos = if (c != null && c.titleId == controls.title().optString("id")) target(c, now) else controls.timeMs()
            if (!wantPlay) controls.pause()
            // (Play: everyone, the host too, starts together a moment from now. A pause while this TV waits
            // a little ahead for the party is at the party's spot, not this TV's.)
            send(wantPlay, if (wantPlay || held) pos else controls.timeMs(), if (wantPlay) now + START_LEAD_MS else now)
            offline(if (wantPlay) "play" else "pause")
            return
        }
        val c = cmd()
        // (The host has paused, or a start is on its way: nothing to do for this TV alone.)
        if (!pausedByMe && c != null && c.titleId == controls.title().optString("id")) {
            if (!c.playing) return controls.note(heldWords(c))
            if (held) return controls.note(if (liningUp) LINE_UP else "Starting with the party…")
        }
        val playingNow = controls.isPlaying() && !held
        val wantPlay = play ?: !playingNow
        if (!wantPlay) {
            if (!playingNow && pausedByMe) return
            pausedByMe = true
            controls.pause()
            controls.note("Paused just for you. The party plays on: Catch up from the party.")
        } else {
            if (!pausedByMe && playingNow) return
            // (The host has paused, or is picking something else: back with the party, paused.)
            if (c == null || c.titleId != controls.title().optString("id") || !c.playing) {
                pausedByMe = false
                ownPaceMs = null
                say()
                handler.removeCallbacks(check)
                handler.post(check)
                return controls.note(heldWords(c))
            }
            pausedByMe = false
            // (Playing on from here: the party's this far ahead now, kept as this member's pace.)
            val behind = partyAt(now) - controls.timeMs()
            ownPaceMs = if (behind > PartySync.DEAD_BAND_MS) behind else null
            held = false
            controls.play()
            jumped()
        }
        say()
    }

    /** A jump the viewer asked for (to [to] ms). The host's moves the party; a member may move about
     *  behind the party (watching at their own pace), never ahead of it. Returns whether to jump. */
    fun seek(to: Long): Boolean {
        val now = Party.relayNow() ?: return false.also { controls.note("Connecting to the party…") }
        if (host) {
            val c = cmd()
            // (Before the first start of this title, the host just moves its own start point.)
            if (c == null || c.titleId != controls.title().optString("id")) return true
            // (Holding everyone while this TV catches up: the film is still playing, and plays on from there.)
            val playing = c.playing || stallParty != null
            stallParty = null
            // (Playing: everyone, the host too, lands there and starts a few seconds later, buffers full.)
            val at = now + if (playing) Party.inUse.jumpWaitMs else START_LEAD_MS
            ownJump = "$playing|${maxOf(0L, to)}|$at"
            send(playing, to, at)
            offline("jump")
            return true
        }
        val behind = partyAt(now) - to
        if (behind < -PartySync.DEAD_BAND_MS) {
            controls.note("The host controls playback")
            return false
        }
        ownPaceMs = if (behind > PartySync.DEAD_BAND_MS) behind else null
        jumped()
        say()
        return true
    }

    /** The host's TV fell behind and holds everyone paused while it plays on to them: the others' spot
     *  then (null: no stall). With the stall command's relay time, when it began (steady clock) and this
     *  TV's time at the last check. */
    private var stallParty: Long? = null
    private var stallCmdAt = 0L
    private var stallSince = 0L
    private var stallLastTime = -1L
    /** When the host's TV held everyone for itself, and when this member's TV caught up by itself, lately
     *  (steady clock): each only a couple of times in a few minutes. */
    private val stalls = ArrayList<Long>()
    private val autoCatchUps = ArrayList<Long>()

    /** A note for the host whose command was kept for later: the link to the party is down just now. */
    private fun offline(what: String) {
        if (Party.state?.link != Party.Link.CONNECTED) controls.note("Not connected. Your $what will reach the others when you're back.")
    }

    /** What a member is told on OK while the party holds this film: why it isn't playing. */
    private fun heldWords(c: Cmd?): String = when {
        c == null -> "Waiting for the host to start"
        c.titleId != controls.title().optString("id") -> "The host is picking something else to watch"
        c.stall -> "Waiting for ${hostName() ?: "the host"}'s TV…"
        !started() -> "Waiting for the host to start"
        else -> "The host paused"
    }

    private fun hostName(): String? = Party.state?.members?.firstOrNull { it.host }?.name?.takeIf { it.isNotBlank() }

    /** Party.droppedCmds when [mine] was sent. */
    private var mineDrops = 0

    /** The paused command last moved to (so a new one from the host is followed at once). */
    private var pausedFor: String? = null

    /** Started together on this TV: no more countdown card for this film. */
    private var begun = false

    /** The countdown card: null for none, [WAITING] while everyone gets ready (before the first start),
     *  else the ms left until the start everyone counts down to. */
    fun countdown(): Long? {
        if (!inParty || !ready || begun || pausedByMe) return null
        val title = controls.title().optString("id")
        val c = cmd()
        val now = Party.relayNow() ?: return null
        if (c != null && c.titleId == title && c.playing) {
            if (now < c.at) return c.at - now
            begun = true
            Party.startedTitle = title
            return null
        }
        // (Not started yet: everyone's getting ready. Started already (paused now, or joined late): no card.)
        val snap = Party.state?.snap
        val started = if (host) Party.startedTitle == title else snap?.started == true && snap.title.optString("id") == title
        if (!started) return WAITING
        begun = true
        return null
    }

    /** How far behind the party this TV is now (ms), while it's paused for itself, at its own pace or has
     *  fallen behind; null when it's in step. */
    fun behindNow(): Long? {
        if (!inParty || host || !(pausedByMe || ownPaceMs != null || behindSaid > 0)) return null
        val now = Party.relayNow() ?: return ownPaceMs ?: behindSaid
        return (partyAt(now) - controls.timeMs()).coerceAtLeast(0)
    }

    /** Back in step with the party. */
    fun catchUp() {
        if (!inParty) return
        ownPaceMs = null
        behindSaid = 0
        pausedByMe = false
        val now = Party.relayNow() ?: return
        val c = cmd()?.takeIf { it.titleId == controls.title().optString("id") } ?: return
        // (A new plan, even for the command it last started with; said while the picture waits.)
        if (c.playing) lineUp(c, now) else { controls.seekTo(target(c, now)); jumped() }
        say()
    }

    /** The member's nudge (−5/−1/+1/+5 s), kept for the title. */
    fun nudge(byMs: Long) {
        if (!inParty) return
        nudgeMs += byMs
        // (Paused just for you: the nudge waits for Catch up; the film stays where you paused it. A file still
        // opening: its first picture opens at the nudged spot.)
        if (pausedByMe || !ready) return
        val now = Party.relayNow() ?: return
        val c = cmd()?.takeIf { it.titleId == controls.title().optString("id") } ?: return
        if (!c.playing) { controls.seekTo(target(c, now)); jumped(); return }
        // (Waiting for a start already: planned again for the new spot, no extra wait.)
        if (held) { planned = null; planStart(c, now + START_LEAD_MS); return }
        // (A small one (a second): by speed, unseen and unheard; the timeline's checks start over from here.
        // A big one: paused a moment, moved there if it must be, then played in step, never a jump on the
        // playing film.)
        if (kotlin.math.abs(byMs) < BIG_NUDGE_MS) { gaps.clear(); settleUntil = 0L; nudging = true } else lineUp(c, now)
    }

    /** The audio track was switched, and what libVLC has of the old one must go (a jump does that). In a
     *  playing party the jump is made paused and a little ahead, then played exactly in step, never on the
     *  playing film. False: the player jumps in place itself (paused, or no party timeline to follow). */
    fun audioSwitched(): Boolean {
        // (Not playing yet (held for a start: a late join, a reopen): the jump in place costs nothing seen,
        // and the start already planned stays.)
        if (!inParty || !ready || pausedByMe || held || !controls.isPlaying()) return false
        val now = Party.relayNow() ?: return false
        val c = cmd()?.takeIf { it.playing && it.titleId == controls.title().optString("id") } ?: return false
        lineUp(c, now, jump = true)
        return true
    }

    /** Whether this title has had its first start (on this TV, or in the room). */
    fun started(): Boolean = begun || Party.state?.snap?.let { it.started && it.title.optString("id") == titleId() } == true

    /** A playing film paused and planned again (a correction, an audio switch, a big nudge, catching up):
     *  said while the picture waits ([words]; null when the caller says its own), and OK meanwhile says it too. */
    private fun lineUp(c: Cmd, now: Long, jump: Boolean = false, words: String? = LINE_UP) {
        planned = null
        planStart(c, now + START_LEAD_MS, jump)
        if (!held) return
        liningUp = true
        if (words != null && begun && planWait > 2_000) controls.note(words)
    }

    // ---------- Following the timeline ----------

    /** The command to follow: the host's own until the relay sends it back, else the room's latest. */
    private fun cmd(): Cmd? {
        val s = Party.state?.snap
        val room = s?.let { Cmd(it.playing, it.pos, it.at, it.title.optString("id"), it.n, it.stall, it.jumpWait) }
        // (Given up on by the room after a long reconnect: the room's is the one now, and the host is told.)
        mine?.takeIf { mineDrops != Party.droppedCmds }?.let { lost ->
            mine = null
            if (!lost.stall) controls.note(if (lost.playing) "Your play didn't reach the party." else "Your pause didn't reach the party.")
        }
        val m = mine ?: return room
        // (Back from the relay: the room's is the one now.)
        if (room != null && room.pos == m.pos && room.at == m.at && room.playing == m.playing) {
            mine = null
            return room
        }
        return m
    }

    /** Where this TV should be: the party's spot, less its own pace, plus its nudge. */
    private fun target(c: Cmd, now: Long) =
        PartySync.target(c.playing, c.pos, c.at, now, if (pausedByMe) 0 else ownPaceMs ?: 0, nudgeMs, controls.lengthMs())

    /** Where the party is (its pace, not this member's; the nudge kept). */
    private fun partyAt(now: Long): Long {
        val c = cmd() ?: return controls.timeMs()
        return PartySync.target(c.playing, c.pos, c.at, now, 0, nudgeMs, controls.lengthMs())
    }

    /** [replan] false: the same timeline sent again (a new pick), so a start planned for it stands. */
    private fun send(playing: Boolean, pos: Long, at: Long, replan: Boolean = true, stall: Boolean = false) {
        // (The room's title, poster and facts kept, while it's the same film; the player's own for a new one.)
        val own = controls.title()
        val title = Party.state?.snap?.title?.takeIf { it.optString("id") == own.optString("id") } ?: own
        // (The party's version, picked in the room and kept from Start on: a file changed here (a failover,
        // a quality picked) is this TV's own business.)
        val pick = Party.state?.snap?.takeIf { it.title.optString("id") == title.optString("id") }?.pick
        Party.command(title, pick, playing, pos, at, stall = stall)
        mine = Cmd(playing, maxOf(0L, pos), at, title.optString("id"), Long.MAX_VALUE, stall)
        mineDrops = Party.droppedCmds
        if (replan) planned = null
        handler.removeCallbacks(check)
        handler.post(check)
    }

    /** In place for [c] at relay time [at], then played exactly then (once per command). [jump]: moved
     *  even when near (an audio switch drops what's buffered that way), paused and a little ahead. */
    private fun planStart(c: Cmd, at: Long, jump: Boolean = false) {
        // (Planned once per command: party messages meanwhile don't plan it again.)
        val key = "${c.playing}|${c.pos}|${c.at}"
        if (planned == key) return
        planned = key
        val now = Party.relayNow() ?: return
        val plan = ++planSerial
        liningUp = false
        nudging = false
        if (controls.isPlaying()) { quietPauses++; controls.pause() }
        held = true
        // A jump on a paused file drops its buffer, and loading it again made a start ~10 s late on the TV.
        // So: a file a little ahead of the spot stays where it is and plays when the party gets there; one
        // behind it, or far off, jumps.
        val spot = target(c, at)
        val ahead = controls.timeMs() - spot
        var startAt = at
        // (The host's own jump: its player moves itself there; it starts on time, never waits. Only that
        // very command: any other of the host's, a reopened file say, is planned as everyone's is.)
        val own = host && ownJump == key
        if (own) Unit
        else if (!jump && c.playing && ahead > PartySync.DEAD_BAND_MS && ahead <= MAX_WAIT_AHEAD_MS) startAt = at + ahead
        else if (jump || kotlin.math.abs(ahead) > PartySync.DEAD_BAND_MS) {
            // (A jump drops the buffer: it lands a few seconds ahead and waits there for the party.)
            if (c.playing) { startAt = maxOf(at, now + c.jumpWait); controls.seekTo(target(c, startAt)) } else controls.seekTo(spot)
        }
        val serial = openSerial
        planWait = maxOf(0L, startAt - now)
        handler.postDelayed({
            // (A newer plan since: this one's play is dropped.)
            if (plan != planSerial) return@postDelayed
            if (inParty && ready && openSerial == serial && !pausedByMe && cmd()?.let { it.playing && it.pos == c.pos && it.at == c.at } == true) {
                held = false
                liningUp = false
                if (rate != 1f) { rate = 1f; controls.setRate(1f) }
                controls.play()
                jumped()
                if (ownPaceMs == null && behindSaid > 0) { behindSaid = 0; say() }
            } else if (planned == key) planned = null
        }, maxOf(0L, startAt - now))
    }

    private val check = object : Runnable {
        override fun run() {
            follow()
            handler.postDelayed(this, PartySync.CHECK_MS)
        }
    }

    private fun onParty() {
        val st = Party.state ?: return
        if (st.ended != null) {
            if (!gone) controls.note(endedLine(st.ended, hostName() ?: "The host", st.host))
            return end()
        }
        // (A new command: acted on now, not at the next check.)
        handler.removeCallbacks(check)
        handler.post(check)
    }

    private fun follow() {
        if (!inParty || !ready || filmEnded) return
        val now = Party.relayNow() ?: return
        val c = cmd()
        // No command for this title yet: the host starts it (a new title in a party room starts the
        // same way as the first). A command for another title is the party room screen's to open.
        // (The host's start was taken back, its player closed before the film began: back to the room.)
        if (!host && c != null && c.titleId == controls.title().optString("id") && !c.playing &&
            Party.state?.snap?.open == false) return controls.otherTitle()
        if (c == null || c.titleId != controls.title().optString("id")) {
            if (rate != 1f) { rate = 1f; controls.setRate(1f) }
            if (c != null && !host && Party.state?.snap?.open == true) return controls.otherTitle()
            // (The host is picking something else: this film waits, paused, rather than run on alone.)
            if (c != null && !host && controls.isPlaying() && !held) {
                quietPauses++
                controls.pause()
                held = true
                controls.note("The host is picking something else to watch")
            }
            // (The host's own title, with no command yet: started here. A command for another title is
            // the host's new pick: never undone from this player.)
            return if (c == null) startIfHost(now) else Unit
        }
        // (The title picked and opened, not started yet: the host starts it once everyone's ready.)
        if (host && !c.playing && Party.startedTitle != c.titleId && mine == null) return startIfHost(now)
        if (pausedByMe) return
        // (The host's TV, fallen behind, holding everyone: it plays on to them, then all play on together.)
        if (host && stallParty != null && stallFollow(c, now)) return
        // (Paused for everyone and somewhere else: moved now, so its picture refills during the pause rather
        // than at the moment of play.)
        if (!c.playing && !(controls.isPlaying() && !held)) {
            val off = controls.timeMs() - target(c, now)
            // (A new command from the host is followed at once; the settle wait is for this TV's own jumps.)
            val fresh = pausedFor != "${c.pos}|${c.at}"
            if (kotlin.math.abs(off) > PartySync.DEAD_BAND_MS && (fresh || SystemClock.elapsedRealtime() >= settleUntil)) {
                pausedFor = "${c.pos}|${c.at}"
                controls.seekTo(target(c, now))
                jumped()
                if (ownPaceMs == null && behindSaid > 0) { behindSaid = 0; say() }
            }
            return
        }
        if (c.playing && now < c.at) return planStart(c, c.at)
        if (c.playing && held) return planStart(c, now + START_LEAD_MS)
        val settling = SystemClock.elapsedRealtime() < settleUntil
        gaps.add(controls.timeMs() - target(c, now))
        while (gaps.size > 3) gaps.removeAt(0)
        // (Back in step: no longer "behind" on anyone's screen.)
        if (behindSaid > 0 && ownPaceMs == null && !settling && gaps.all { kotlin.math.abs(it) <= PartySync.DEAD_BAND_MS }) { behindSaid = 0; say() }
        // (A small nudge: by speed all the way, not just to the usual half-second band, so the full second moves.)
        if (nudging && c.playing && controls.isPlaying() && !held) {
            val g = gaps.last()
            when {
                kotlin.math.abs(g) < NUDGE_DONE_MS -> nudging = false
                kotlin.math.abs(g) <= PartySync.SPEED_BAND_MS -> {
                    val want = if (g < 0) PartySync.FAST else PartySync.SLOW
                    if (want != rate) { rate = want; controls.setRate(want) }
                    return
                }
                else -> nudging = false
            }
        }
        when (val a = PartySync.decide(c.playing, controls.isPlaying() && !held, gaps, settling, ownPaceMs != null, Party.inUse.behindMs)) {
            PartySync.Action.Nothing -> {}
            PartySync.Action.Play -> planStart(c, now + START_LEAD_MS)
            PartySync.Action.Pause -> {
                // (The host's own pause is on its way already: not paused, nor counted, twice.)
                if (controls.isPlaying() && !(host && mine?.playing == false)) { quietPauses++; controls.pause() }
                held = true
                val spot = target(c, now)
                if (kotlin.math.abs(controls.timeMs() - spot) > PartySync.DEAD_BAND_MS) controls.seekTo(spot)
                if (ownPaceMs == null && behindSaid > 0) { behindSaid = 0; say() }
            }
            is PartySync.Action.Rate -> if (a.rate != rate) { rate = a.rate; controls.setRate(a.rate) }
            // (Never a jump on a playing film (its buffer goes, and it falls behind): paused, moved there if it
            // must be, then played exactly when the party gets there; a TV ahead just waits in place.)
            is PartySync.Action.Jump -> lineUp(c, now)
            // (The host's own TV fell behind (buffering): everyone pauses where they are while it plays on to
            // them, then all play on together, rather than all jumping back. A couple of times in a few minutes
            // at most, and only with the others listening: else it catches up on its own, as a member's does.)
            is PartySync.Action.Behind -> if (host) {
                val steady = SystemClock.elapsedRealtime()
                stalls.removeAll { steady - it >= PartySync.CAP_WINDOW_MS }
                if (PartySync.underCap(stalls, steady) && Party.state?.link == Party.Link.CONNECTED) {
                    stalls += steady
                    val party = partyAt(now)
                    stallParty = party
                    stallCmdAt = now
                    stallSince = steady
                    stallLastTime = -1L
                    send(false, party, now, stall = true)
                    controls.note("Your TV fell behind. Paused everyone for a moment.")
                } else {
                    lineUp(c, now, words = null)
                    controls.note("Your TV fell behind. Catching up…")
                }
            } else {
                if (rate != 1f) { rate = 1f; controls.setRate(1f) }
                val steady = SystemClock.elapsedRealtime()
                autoCatchUps.removeAll { steady - it >= PartySync.CAP_WINDOW_MS }
                // (A few seconds behind (a slow moment on this TV): back in step by itself, a couple of times in
                // a few minutes at most. Further behind, or again and again: the member chooses.)
                if (a.byMs <= AUTO_CATCH_UP_MS && PartySync.underCap(autoCatchUps, steady)) {
                    autoCatchUps += steady
                    if (behindSaid > 0) { behindSaid = 0; say() }
                    lineUp(c, now, words = null)
                    controls.note("Catching up with the party…")
                }
                // (Said when it starts, and again only if it grows by a lot: never over and over.)
                else if (behindSaid == 0L || a.byMs - behindSaid > 15_000) {
                    behindSaid = a.byMs
                    controls.note("You're ${a.byMs / 1000}s behind. Catch up from the party, or keep watching at your pace.")
                    say()
                }
            }
        }
    }

    /** During a stall (the host's TV holding everyone, [c] its pause): true while it still holds them. Once
     *  this TV really plays again and has reached the others (or has held them long enough, or was reopened
     *  and waits on a first picture), everyone plays on together a moment later. */
    private fun stallFollow(c: Cmd, now: Long): Boolean {
        val party = stallParty ?: return false
        // (Anything the host did itself meanwhile (play, pause, a jump, another title): the stall is over.)
        if (c.playing || c.at != stallCmdAt || c.pos != party) { stallParty = null; return false }
        val t = controls.timeMs()
        val moving = controls.isPlaying() && !held && !controls.buffering() && stallLastTime >= 0 && t > stallLastTime
        stallLastTime = t
        if (!held && !PartySync.stallOver(moving, t, party, SystemClock.elapsedRealtime() - stallSince, Party.inUse.stallWaitMs)) return true
        stallParty = null
        if (controls.isPlaying()) { quietPauses++; controls.pause() }
        held = true
        // (From the earlier of the two spots: the one ahead waits there a moment, nobody jumps.)
        send(true, PartySync.stallResumeAt(t, party), now + START_LEAD_MS)
        return true
    }

    /** The host's first start: once this TV and everyone here is ready (at most 10 s after this TV). */
    private fun startIfHost(now: Long) {
        val title = controls.title().optString("id")
        if (!host || Party.startedTitle == title) return
        // (Not waited for: those whose Nightcap found nothing, or couldn't check; "Start without Leo".)
        val others = Party.state?.members.orEmpty().filter { m ->
            m.here && !m.host && !(m.status?.optString("title") == title && m.status?.optString("copy") in setOf("none", "unknown"))
        }
        // (Ready for this title: a status left from another title doesn't count.)
        val allReady = others.all { it.status?.optBoolean("ready") == true && it.status?.optString("title") == title }
        if (!allReady && SystemClock.elapsedRealtime() - readySince < START_WAIT_MS) return
        Party.startedTitle = title
        // (The first start: counted down, 3-2-1, on every TV at once.)
        send(true, controls.timeMs(), now + Party.inUse.countdownMs)
    }

    /** This TV's status for the room: ready, and how far behind (sent only when it changed). */
    private fun say() {
        val s = JSONObject().put("ready", ready).put("title", controls.title().optString("id"))
        copy?.let { s.put("copy", it) }
        val behind = ownPaceMs ?: behindSaid.takeIf { it > 0 }
        behind?.let { s.put("behindMs", it) }
        if (pausedByMe) s.put("paused", true)
        if (left) s.put("watching", false)
        Party.status(s)
    }

    private fun endedLine(reason: String, host: String, mine: Boolean) = when (reason) {
        // (The host's own TV: it ended it.)
        "host" -> if (mine) "You ended the party. You keep watching on your own." else "$host ended the party. You keep watching on your own."
        "left" -> "You left the party. You keep watching on your own."
        "full" -> "The party is full. You keep watching on your own."
        "host_gone" -> "$host was away too long, so the party ended. You keep watching on your own."
        "expired" -> "Parties last ${Party.lifeWords()}, so this one ended. You keep watching on your own."
        "stopped" -> "The party server restarted, so the party ended. You keep watching on your own."
        "budget" -> "The party reached its limit, so it ended. You keep watching on your own."
        else -> "The party ended. You keep watching on your own."
    }

    companion object {
        /** Said while a playing film waits a moment to line up again. */
        private const val LINE_UP = "Lining up with the party…"
        /** A nudge this big or bigger is made by a short pause; smaller ones by speed. */
        private const val BIG_NUDGE_MS = 5_000L
        /** A small nudge is done once the picture is this close to its spot. */
        private const val NUDGE_DONE_MS = 150L
        /** A member this far behind at most (a slow moment on its TV) catches up by itself. */
        private const val AUTO_CATCH_UP_MS = 30_000L
        /** [countdown]: everyone's getting ready, no start yet. */
        const val WAITING = -1L
        /** How far ahead a start or jump is set, so every TV is in place for it. */
        const val START_LEAD_MS = 1_500L
        /** A film opened into a playing party opens this far ahead (opening took ~2 s on the TV, plus the
         *  link's lookup): it then waits on its first picture for the party to get there, never a jump. */
        const val OPEN_LEAD_MS = 6_000L
        /** A file this far ahead of the party at most waits, paused, for the party to reach it. */
        private const val MAX_WAIT_AHEAD_MS = 12_000L
        /** The host waits at most this long for everyone to be ready. */
        const val START_WAIT_MS = 10_000L
        private const val UNMUTE_AFTER_MS = 300L
    }
}
