package local.nightcap

import local.nightcap.PartySync.Action
import org.junit.Assert.assertEquals
import org.junit.Test

/** The watch-party timeline rules. */
class PartySyncTest {
    /** The server's defaults: "behind" past 3 s, the host's TV holds everyone at most 20 s. */
    private val BEHIND = 3_000L
    private val STALL = 20_000L

    @Test fun whereTheFilmShouldBe() {
        // Playing from 5:00 since relay time 1,000: at relay 4,000 it's 5:03.
        assertEquals(303_000L, PartySync.target(true, 300_000, 1_000, 4_000))
        assertEquals(300_000L, PartySync.target(false, 300_000, 1_000, 60_000))
        // At my own pace, 20 s behind; nudged 2 s earlier.
        assertEquals(281_000L, PartySync.target(true, 300_000, 1_000, 4_000, delayMs = 20_000, nudgeMs = -2_000))
        // Never before the start or past the end.
        assertEquals(0L, PartySync.target(true, 1_000, 10_000, 5_000))
        assertEquals(888_000L, PartySync.target(true, 887_000, 0, 10_000, length = 888_000))
    }

    @Test fun inSyncDoesNothing() {
        assertEquals(Action.Rate(1f), PartySync.decide(true, true, listOf(120, -300), settling = false, ownPace = false, BEHIND))
    }

    @Test fun aLittleBehindSpeedsUpAheadSlowsDown() {
        assertEquals(Action.Rate(PartySync.FAST), PartySync.decide(true, true, listOf(-900, -1_200), false, false, BEHIND))
        assertEquals(Action.Rate(PartySync.SLOW), PartySync.decide(true, true, listOf(800, 2_500), false, false, BEHIND))
    }

    @Test fun aSmallGapThatStaysIsClosedBySpeed() {
        // (0.45 s late at three checks in a row: closed by speed; at two, or while settling, or mixed: left.)
        assertEquals(Action.Rate(PartySync.FAST), PartySync.decide(true, true, listOf(-429, -470, -423), false, false, BEHIND))
        assertEquals(Action.Rate(PartySync.SLOW), PartySync.decide(true, true, listOf(300, 450, 250), false, false, BEHIND))
        assertEquals(Action.Rate(1f), PartySync.decide(true, true, listOf(-429, -470), false, false, BEHIND))
        assertEquals(Action.Rate(1f), PartySync.decide(true, true, listOf(-429, -470, -423), settling = true, ownPace = false, BEHIND))
        assertEquals(Action.Rate(1f), PartySync.decide(true, true, listOf(-429, -150, -423), false, false, BEHIND))
        assertEquals(Action.Rate(1f), PartySync.decide(true, true, listOf(300, -300, 300), false, false, BEHIND))
    }

    @Test fun oneOddReadingIsntActedOn() {
        assertEquals(Action.Rate(1f), PartySync.decide(true, true, listOf(100, -2_000), false, false, BEHIND))
        assertEquals(Action.Nothing, PartySync.decide(true, true, listOf(-5_000), false, false, BEHIND))
    }

    @Test fun farBehindIsTheMembersChoiceFarAheadJumpsBack() {
        assertEquals(Action.Behind(20_000), PartySync.decide(true, true, listOf(-19_000, -20_000), false, false, BEHIND))
        assertEquals(Action.Jump(-8_000), PartySync.decide(true, true, listOf(7_900, 8_000), false, false, BEHIND))
    }

    @Test fun settlingOnlyBySpeed() {
        assertEquals(Action.Rate(PartySync.FAST), PartySync.decide(true, true, listOf(-4_000, -3_800), settling = true, ownPace = false, BEHIND))
        assertEquals(Action.Rate(PartySync.SLOW), PartySync.decide(true, true, listOf(5_000, 4_000), settling = true, ownPace = false, BEHIND))
    }

    @Test fun ownPaceKeepsItsDelay() {
        assertEquals(Action.Jump(6_000), PartySync.decide(true, true, listOf(-6_000, -6_000), settling = false, ownPace = true, BEHIND))
    }

    @Test fun playAndPauseFollowTheHost() {
        assertEquals(Action.Pause, PartySync.decide(false, true, listOf(0, 0), false, false, BEHIND))
        assertEquals(Action.Nothing, PartySync.decide(false, false, emptyList(), false, false, BEHIND))
        assertEquals(Action.Play, PartySync.decide(true, false, emptyList(), false, false, BEHIND))
    }

    @Test fun capsCountOnlyTheLastFewMinutes() {
        val min = 60_000L
        assertEquals(true, PartySync.underCap(emptyList(), 10 * min))
        assertEquals(true, PartySync.underCap(listOf(9 * min), 10 * min))
        // Twice in five minutes: no third.
        assertEquals(false, PartySync.underCap(listOf(6 * min, 9 * min), 10 * min))
        // One of them more than five minutes ago: one more is fine.
        assertEquals(true, PartySync.underCap(listOf(5 * min, 9 * min), 10 * min))
    }

    @Test fun aStallEndsOnlyOnceTheHostsTvReallyPlaysAndHasCaughtUp() {
        // Still buffering, or playing but not yet where the others wait: everyone keeps waiting.
        assertEquals(false, PartySync.stallOver(moving = false, hostAt = 100_000, partyAt = 100_000, waitedMs = 5_000, maxWaitMs = STALL))
        assertEquals(false, PartySync.stallOver(moving = true, hostAt = 97_000, partyAt = 100_000, waitedMs = 5_000, maxWaitMs = STALL))
        // Playing again and there (or within the dead band): all play on.
        assertEquals(true, PartySync.stallOver(moving = true, hostAt = 99_700, partyAt = 100_000, waitedMs = 5_000, maxWaitMs = STALL))
        assertEquals(true, PartySync.stallOver(moving = true, hostAt = 101_500, partyAt = 100_000, waitedMs = 5_000, maxWaitMs = STALL))
        // Held long enough: all play on, whatever the host's TV is doing.
        assertEquals(true, PartySync.stallOver(moving = false, hostAt = 90_000, partyAt = 100_000, waitedMs = STALL, maxWaitMs = STALL))
    }

    @Test fun theBehindSettingMovesOnlyTheBehindLine() {
        // 5 s behind: past the default 3 s, a choice; with "behind" at 8 s, caught up by speed.
        assertEquals(Action.Behind(5_000), PartySync.decide(true, true, listOf(-5_000, -5_000), false, false, BEHIND))
        assertEquals(Action.Rate(PartySync.FAST), PartySync.decide(true, true, listOf(-5_000, -5_000), false, false, 8_000))
        // 2 s behind with "behind" at 1 s: a choice.
        assertEquals(Action.Behind(2_000), PartySync.decide(true, true, listOf(-2_000, -2_000), false, false, 1_000))
        // Ahead is the same whatever it is: 5 s ahead jumps back, 2 s ahead slows down.
        assertEquals(Action.Jump(-5_000), PartySync.decide(true, true, listOf(5_000, 5_000), false, false, 8_000))
        assertEquals(Action.Rate(PartySync.SLOW), PartySync.decide(true, true, listOf(2_000, 2_000), false, false, 1_000))
    }

    @Test fun theStallWaitIsTheSettings() {
        assertEquals(false, PartySync.stallOver(moving = false, hostAt = 90_000, partyAt = 100_000, waitedMs = 9_999, maxWaitMs = 10_000))
        assertEquals(true, PartySync.stallOver(moving = false, hostAt = 90_000, partyAt = 100_000, waitedMs = 10_000, maxWaitMs = 10_000))
    }

    @Test fun afterAStallEveryonePlaysOnFromTheEarlierSpot() {
        // The host's TV a little past the others: it waits in place; the others are where they paused.
        assertEquals(100_000L, PartySync.stallResumeAt(hostAt = 101_500, partyAt = 100_000))
        // Still short of them (held too long): they wait in place for it.
        assertEquals(96_000L, PartySync.stallResumeAt(hostAt = 96_000, partyAt = 100_000))
    }
}
