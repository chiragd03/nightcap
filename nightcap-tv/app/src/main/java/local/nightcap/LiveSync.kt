package local.nightcap

/**
 * A live channel's party: the timeline rules, kept apart from the player so they can be tested on their own.
 *
 * Everyone plays the same link (the host's), so the same moment of the broadcast has the same name on
 * every TV: its clock stamp (HLS `EXT-X-PROGRAM-DATE-TIME`), or, without stamps, its segment number and
 * the ms into that segment. The party's anchor says which moment was on screen at relay time `at`; the
 * broadcast runs at 1x, so the moment to show now is the anchor plus the time since. Each TV finds that
 * moment in its own stream and moves to it: nothing when close, a little faster or slower when near
 * (a seek where speed can't work), else a seek, never past what its stream still holds. A plain TS
 * stream has neither name: it plays near the live edge, as close as the TVs' connections allow.
 */
object LiveSync {
    const val DEAD_BAND_MS = 500L
    /** By speed only up to this; past it a seek (at 3%, 1 s takes about 33 s). */
    const val SPEED_BAND_MS = 1_000L
    const val SETTLE_MS = 10_000L
    const val FAST = 1.03f
    const val SLOW = 0.97f
    /** The host's TV names a fresh moment this often (a TV places an older one by the segments' usual length). */
    const val ANCHOR_EVERY_MS = 60_000L
    /** A segment moment is placed by the usual length at most this many segments outside a TV's window. */
    const val MAX_SEGS_OUT = 100
    /** A gap in the segment numbers or stamps bigger than this (beyond the time gone by) is a reset:
     *  an ad break, a restart of the stream. */
    const val RESET_MS = 5_000L
    /** A plain TS stream is held back by pausing, at most this long (its server may drop a stalled
     *  connection; the buffer grows by the stream's rate meanwhile). */
    const val MAX_HOLD_MS = 40_000L

    /** A moment of the broadcast: its clock stamp (ms), or its segment number and the ms into it. */
    sealed class Moment {
        data class Stamp(val ms: Long) : Moment()
        data class Segment(val seq: Long, val ms: Long) : Moment()
    }

    /** One segment of this TV's live window: its number, where it starts in the player's own time and how long. */
    data class Seg(val seq: Long, val startMs: Long, val durMs: Long)

    /** Where the party's [anchor] moment (on screen at relay time [at]) is in this TV's own player time,
     *  at relay time [now]: with stamps, [windowStartMs] (the stamp of the player's time 0); with segment
     *  numbers, this TV's [window]. Null when this TV can't place it (no stamps here, its segments too far
     *  from the anchor's: wait for a new anchor). */
    fun target(anchor: Moment, at: Long, now: Long, windowStartMs: Long?, window: List<Seg>): Long? {
        val since = now - at
        return when (anchor) {
            is Moment.Stamp -> windowStartMs?.let { anchor.ms + since - it }
            is Moment.Segment -> place(anchor, window)?.let { it + since }
        }
    }

    /** Where segment moment [m] is in this TV's player time: inside its window exactly; outside it (an
     *  anchor named up to a minute ago, a window that has slid on) by the segments' usual length, up to
     *  [MAX_SEGS_OUT] segments; else null. Worked out afresh at each check from the window as it is then. */
    fun place(m: Moment.Segment, window: List<Seg>): Long? {
        if (window.isEmpty()) return null
        window.firstOrNull { it.seq == m.seq }?.let { return it.startMs + m.ms }
        val first = window.first()
        val last = window.last()
        val usual = window.map { it.durMs }.sorted()[window.size / 2]
        if (usual <= 0) return null
        return when {
            m.seq < first.seq && first.seq - m.seq <= MAX_SEGS_OUT -> first.startMs - (first.seq - m.seq) * usual + m.ms
            m.seq > last.seq && m.seq - last.seq <= MAX_SEGS_OUT -> last.startMs + last.durMs + (m.seq - last.seq - 1) * usual + m.ms
            else -> null
        }
    }

    /** The moment on screen at player time [posMs]: by stamp when [windowStartMs] is known, else by the
     *  segment of [window] it's in; null when neither (a plain TS stream). */
    fun momentAt(posMs: Long, windowStartMs: Long?, window: List<Seg>): Moment? {
        if (windowStartMs != null) return Moment.Stamp(windowStartMs + posMs)
        val s = window.lastOrNull { it.startMs <= posMs } ?: return null
        return Moment.Segment(s.seq, posMs - s.startMs)
    }

    /** Whether the broadcast restarted between two moments [ms] apart on the relay clock (stamps jumped,
     *  segment numbers went back or far ahead): the anchor is no good, a new one is needed. */
    fun isReset(before: Moment, after: Moment, elapsedMs: Long, segMs: Long): Boolean = when {
        before is Moment.Stamp && after is Moment.Stamp -> kotlin.math.abs(after.ms - before.ms - elapsedMs) > RESET_MS
        before is Moment.Segment && after is Moment.Segment -> {
            val expected = if (segMs > 0) elapsedMs / segMs else 0
            val moved = after.seq - before.seq
            moved < 0 || (segMs > 0 && kotlin.math.abs(moved - expected) * segMs > RESET_MS + segMs)
        }
        else -> true
    }

    sealed class Action {
        object Nothing : Action()
        data class Rate(val rate: Float) : Action()
        /** Move to player time [to]. */
        data class Seek(val to: Long) : Action()
        /** Pause [ms] then play on (a stream that can't seek, ahead of the party). */
        data class Hold(val ms: Long) : Action()
        /** Further behind than the stream lets it go forward: it plays at its newest; [byMs] behind. */
        data class Behind(val byMs: Long) : Action()
        /** The party's moment has left this TV's stream: it plays at its oldest; [byMs] ahead. */
        data class Ahead(val byMs: Long) : Action()
    }

    /**
     * What to do now. [gaps]: the player's position minus the target at the last few checks, newest last
     * (positive: ahead); acted on only when the last two agree. [seekable]: the player's time it can move
     * to now (its window), null when it can't move at all (a plain TS stream). [speedWorks]: false when
     * the sound goes out as-is to an amplifier (passthrough), where a speed change does nothing.
     */
    fun decide(gaps: List<Long>, target: Long, seekable: LongRange?, speedWorks: Boolean, settling: Boolean): Action {
        if (gaps.size < 2) return Action.Nothing
        val (a, b) = gaps[gaps.size - 2] to gaps[gaps.size - 1]
        fun band(g: Long) = when {
            kotlin.math.abs(g) < DEAD_BAND_MS -> 0
            kotlin.math.abs(g) <= SPEED_BAND_MS -> if (g > 0) 1 else -1
            else -> if (g > 0) 2 else -2
        }
        if (band(a) != band(b)) return Action.Rate(1f)
        val near = kotlin.math.abs(band(b)) == 1
        if (band(b) == 0) return Action.Rate(1f)
        // Near, or far but just moved (a seek lands a little off): by speed, where speed works.
        if ((near || settling) && speedWorks) return Action.Rate(if (b > 0) SLOW else FAST)
        if (settling) return Action.Rate(1f)
        if (seekable == null) {
            // (A plain TS stream: ahead, it waits; behind, nothing it can do.)
            return if (b > 0) Action.Hold(minOf(b, MAX_HOLD_MS)) else Action.Behind(-b)
        }
        val pos = target + b
        return when {
            // (The party's moment isn't in this TV's stream yet: as close as it can, then it says so.)
            target > seekable.last -> if (seekable.last - pos > DEAD_BAND_MS) Action.Seek(seekable.last) else Action.Behind(target - seekable.last)
            target < seekable.first -> if (pos - seekable.first > DEAD_BAND_MS) Action.Seek(seekable.first) else Action.Ahead(seekable.first - target)
            else -> Action.Seek(target)
        }
    }

    /** The host's TV: whether it's time to name a fresh moment ([lastAt], relay time of the last anchor). */
    fun anchorDue(lastAt: Long?, now: Long): Boolean = lastAt == null || now - lastAt >= ANCHOR_EVERY_MS
}
