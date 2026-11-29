package local.nightcap

import local.nightcap.LiveSync.Action
import local.nightcap.LiveSync.Moment
import local.nightcap.LiveSync.Seg
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LiveSyncTest {
    // Six 6-second segments, numbered 100-105, the window starting at player time 60 s.
    private val window = (0 until 6).map { Seg(100L + it, 60_000L + it * 6_000L, 6_000L) }

    @Test fun stampTargetIsTheAnchorPlusTimeSinceInThisPlayersTime() {
        // The host showed the moment stamped 1_000_000 at relay time 5000; now is 7000; this player's
        // time 0 is stamped 900_000.
        assertEquals(102_000L, LiveSync.target(Moment.Stamp(1_000_000), 5_000, 7_000, 900_000, emptyList()))
        // No stamps on this TV: can't place it.
        assertNull(LiveSync.target(Moment.Stamp(1_000_000), 5_000, 7_000, null, window))
    }

    @Test fun segmentTargetInsideTheWindow() {
        assertEquals(72_000L + 2_500 + 1_000, LiveSync.target(Moment.Segment(102, 2_500), 0, 1_000, null, window))
    }

    @Test fun segmentJustOutsideTheWindowIsPlacedByTheUsualLength() {
        assertEquals(60_000L - 12_000 + 100, LiveSync.place(Moment.Segment(98, 100), window))
        assertEquals(96_000L + 6_000 + 100, LiveSync.place(Moment.Segment(107, 100), window))
        // An anchor a minute old (ten segments before the window): by the usual length.
        assertEquals(60_000L - 60_000 + 100, LiveSync.place(Moment.Segment(90, 100), window))
        // Too far either side, or no window: null (wait for a new anchor).
        assertNull(LiveSync.place(Moment.Segment(-1, 0), window))
        assertNull(LiveSync.place(Moment.Segment(206, 0), window))
        assertNull(LiveSync.place(Moment.Segment(100, 0), emptyList()))
    }

    @Test fun momentAtByStampElseBySegmentElseNothing() {
        assertEquals(Moment.Stamp(905_000), LiveSync.momentAt(5_000, 900_000, window))
        assertEquals(Moment.Segment(103, 1_500), LiveSync.momentAt(79_500, null, window))
        assertNull(LiveSync.momentAt(5_000, null, emptyList()))
        // Placed again, the same moment comes back to the same player time.
        val m = LiveSync.momentAt(79_500, null, window) as Moment.Segment
        assertEquals(79_500L, LiveSync.place(m, window))
    }

    @Test fun resetsAreStampJumpsAndSegmentNumbersGoingBackOrFarAhead() {
        assertFalse(LiveSync.isReset(Moment.Stamp(1_000), Moment.Stamp(61_000), 60_000, 6_000))
        assertTrue(LiveSync.isReset(Moment.Stamp(1_000), Moment.Stamp(200_000), 60_000, 6_000))
        assertFalse(LiveSync.isReset(Moment.Segment(100, 0), Moment.Segment(110, 0), 60_000, 6_000))
        assertTrue(LiveSync.isReset(Moment.Segment(100, 0), Moment.Segment(3, 0), 60_000, 6_000))
        assertTrue(LiveSync.isReset(Moment.Segment(100, 0), Moment.Segment(150, 0), 60_000, 6_000))
        // From stamps to none (or the other way): a different stream, a reset.
        assertTrue(LiveSync.isReset(Moment.Stamp(1_000), Moment.Segment(1, 0), 1_000, 6_000))
    }

    private val inWindow = 60_000L..96_000L

    @Test fun closeIsLeftAloneAndOneOddReadingIsntActedOn() {
        assertEquals(Action.Nothing, LiveSync.decide(listOf(300), 70_000, inWindow, true, false))
        assertEquals(Action.Rate(1f), LiveSync.decide(listOf(300, -200), 70_000, inWindow, true, false))
        assertEquals(Action.Rate(1f), LiveSync.decide(listOf(300, 5_000), 70_000, inWindow, true, false))
    }

    @Test fun nearBySpeedOrBySeekWhereSpeedDoesNothing() {
        assertEquals(Action.Rate(LiveSync.SLOW), LiveSync.decide(listOf(800, 800), 70_000, inWindow, true, false))
        assertEquals(Action.Rate(LiveSync.FAST), LiveSync.decide(listOf(-800, -800), 70_000, inWindow, true, false))
        assertEquals(Action.Seek(70_000), LiveSync.decide(listOf(800, 800), 70_000, inWindow, false, false))
    }

    @Test fun farIsASeekToTheTargetOrAsCloseAsTheWindowAllows() {
        assertEquals(Action.Seek(70_000), LiveSync.decide(listOf(5_000, 5_000), 70_000, inWindow, true, false))
        // The party's moment has left this TV's window: its oldest.
        assertEquals(Action.Seek(60_000), LiveSync.decide(listOf(9_000, 9_000), 55_000, inWindow, true, false))
        // Already at its oldest: no seek again, it says it's ahead.
        assertEquals(Action.Ahead(5_000), LiveSync.decide(listOf(5_000, 5_000), 55_000, inWindow, true, false))
        // Not in its window yet: its newest, then it says it's behind.
        assertEquals(Action.Seek(96_000), LiveSync.decide(listOf(-10_000, -10_000), 100_000, inWindow, true, false))
        assertEquals(Action.Behind(4_000), LiveSync.decide(listOf(-4_000, -4_000), 100_000, inWindow, true, false))
    }

    @Test fun settlingAfterASeekIsBySpeedOnly() {
        assertEquals(Action.Rate(LiveSync.SLOW), LiveSync.decide(listOf(3_000, 3_000), 70_000, inWindow, true, true))
        assertEquals(Action.Rate(1f), LiveSync.decide(listOf(3_000, 3_000), 70_000, inWindow, false, true))
    }

    @Test fun aStreamThatCantMoveHoldsWhenAheadAndSaysWhenBehind() {
        assertEquals(Action.Hold(5_000), LiveSync.decide(listOf(5_000, 5_000), 70_000, null, false, false))
        assertEquals(Action.Hold(LiveSync.MAX_HOLD_MS), LiveSync.decide(listOf(90_000, 90_000), 70_000, null, false, false))
        assertEquals(Action.Behind(5_000), LiveSync.decide(listOf(-5_000, -5_000), 70_000, null, false, false))
    }

    @Test fun anAnchorIsDueAtFirstAndEveryMinute() {
        assertTrue(LiveSync.anchorDue(null, 0))
        assertFalse(LiveSync.anchorDue(1_000, 30_000))
        assertTrue(LiveSync.anchorDue(1_000, 61_000))
    }
}
