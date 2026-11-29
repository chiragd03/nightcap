package local.nightcap

/**
 * The watch-party timeline rules, kept apart from the player so they can be tested on their own.
 *
 * The host's latest command says the film is playing from [Party.Snap.pos] since relay time
 * [Party.Snap.at] (or paused at pos). Every TV works out where it should be now and compares that with
 * its player, every 2 seconds, and decides: nothing, a little faster or slower, or a jump. Right after
 * a start or a jump (or when its own copy was switched) it settles first, by speed only, because jumps
 * in a streamed file land a little off; and a member watching at their own pace is held a fixed delay
 * behind instead.
 */
object PartySync {
    const val CHECK_MS = 2_000L
    const val DEAD_BAND_MS = 500L
    /** Inside the dead band, a gap at least this big on the same side at the last three checks (a start
     *  that landed a little late, say) is still closed by speed: it would otherwise stay for good. */
    const val STEADY_MS = 200L
    const val SPEED_BAND_MS = 3_000L
    const val SETTLE_MS = 10_000L
    const val FAST = 1.05f
    const val SLOW = 0.95f
    /** Something done by this TV on its own (the host's TV holding everyone, a member catching up by
     *  itself) at most [CAP_TIMES] times in [CAP_WINDOW_MS]; after that it's left be. */
    const val CAP_TIMES = 2
    const val CAP_WINDOW_MS = 5 * 60 * 1000L

    sealed class Action {
        object Nothing : Action()
        data class Rate(val rate: Float) : Action()
        /** Move the player by [by] ms (negative: back). */
        data class Jump(val by: Long) : Action()
        /** Further behind than the party's "behind" setting (3 s by default), outside settling: the member
         *  chooses (Catch up or my pace). */
        data class Behind(val byMs: Long) : Action()
        object Pause : Action()
        object Play : Action()
    }

    /** Where the film should be at relay time [now]: [pos] plus the time since [at] while playing
     *  (never before 0, never past [length] when known); [delayMs] for a member at their own pace,
     *  [nudgeMs] for the member's nudge (positive = later in the film). */
    fun target(playing: Boolean, pos: Long, at: Long, now: Long, delayMs: Long = 0, nudgeMs: Long = 0, length: Long = 0): Long {
        val t = (if (playing) pos + (now - at) else pos) - delayMs + nudgeMs
        val clamped = maxOf(0L, t)
        return if (length > 0) minOf(clamped, length) else clamped
    }

    /** Whether one more of a capped thing may happen at [now] (steady clock), given when it [happened] lately. */
    fun underCap(happened: List<Long>, now: Long): Boolean = happened.count { now - it < CAP_WINDOW_MS } < CAP_TIMES

    /** The host's TV, fallen behind, holding everyone paused at [partyAt] while it plays on: whether all play
     *  on now. Only once it's really playing again ([moving]: playing, not buffering, its time going on) and
     *  has reached the others' spot; or after [maxWaitMs] (the party's stall wait) whatever it's doing. */
    fun stallOver(moving: Boolean, hostAt: Long, partyAt: Long, waitedMs: Long, maxWaitMs: Long): Boolean =
        waitedMs >= maxWaitMs || (moving && hostAt >= partyAt - DEAD_BAND_MS)

    /** Where everyone plays on from after a stall: the earlier of the host's TV and the others' spot, so the
     *  one ahead waits there a moment in place and nobody jumps. */
    fun stallResumeAt(hostAt: Long, partyAt: Long): Long = minOf(hostAt, partyAt)

    /**
     * What to do now. [gaps]: the player's position minus the target at the last few checks, newest
     * last (positive: ahead). Acts on a gap only when the last two checks agree on it (one odd reading,
     * a stutter, isn't acted on). [settling]: within 10 s of a start or jump. [ownPace]: the member
     * chose to watch behind (only the fixed delay counts, never "behind"). [behindMs]: further behind than
     * this is far off (the party's "behind" setting); ahead, [SPEED_BAND_MS] is.
     */
    fun decide(shouldPlay: Boolean, isPlaying: Boolean, gaps: List<Long>, settling: Boolean, ownPace: Boolean, behindMs: Long): Action {
        if (!shouldPlay) return if (isPlaying) Action.Pause else Action.Nothing
        if (!isPlaying) return Action.Play
        if (gaps.size < 2) return Action.Nothing
        val (a, b) = gaps[gaps.size - 2] to gaps[gaps.size - 1]
        // Both readings must say the same thing (same side, same band) before acting.
        fun band(g: Long) = when {
            kotlin.math.abs(g) < DEAD_BAND_MS -> 0
            g > 0 && g <= SPEED_BAND_MS -> 1
            g < 0 && -g <= behindMs -> -1
            else -> if (g > 0) 2 else -2
        }
        if (band(a) != band(b)) return Action.Rate(1f)
        return when (band(b)) {
            0 -> {
                val last = gaps.takeLast(3)
                when {
                    settling || last.size < 3 -> Action.Rate(1f)
                    last.all { it >= STEADY_MS } -> Action.Rate(SLOW)
                    last.all { it <= -STEADY_MS } -> Action.Rate(FAST)
                    else -> Action.Rate(1f)
                }
            }
            1 -> Action.Rate(SLOW)
            -1 -> Action.Rate(FAST)
            // Far off: while settling, still by speed (the jump just made lands a little off; another
            // jump would only start over); else a jump if ahead (never ahead of the party), and the
            // member's choice if behind (or held at their pace by speed).
            2 -> if (settling) Action.Rate(SLOW) else Action.Jump(-b)
            else -> when {
                settling -> Action.Rate(FAST)
                ownPace -> Action.Jump(-b)
                else -> Action.Behind(-b)
            }
        }
    }
}
