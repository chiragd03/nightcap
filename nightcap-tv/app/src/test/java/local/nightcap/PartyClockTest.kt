package local.nightcap

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The relay's clock from round trips: the fastest one, the relay's time taken as its middle. */
class PartyClockTest {
    @Test fun fastestRoundTripWins() {
        val samples = listOf(
            PartyClock.Sample(sent = 1_000, relayNow = 50_600, received = 1_400),   // 400 ms trip
            PartyClock.Sample(sent = 2_000, relayNow = 51_060, received = 2_100),   // 100 ms: kept
            PartyClock.Sample(sent = 3_000, relayNow = 52_300, received = 3_900),
        )
        // relay 51,060 at the trip's middle (2,050): offset 49,010.
        assertEquals(49_010L, PartyClock.offset(samples))
    }

    @Test fun noneOrBrokenSamples() {
        assertNull(PartyClock.offset(emptyList()))
        assertNull(PartyClock.offset(listOf(PartyClock.Sample(sent = 5, relayNow = 9, received = 4))))
    }

    @Test fun relayBehindTheTv() {
        assertEquals(-1_000L, PartyClock.offset(listOf(PartyClock.Sample(sent = 10_000, relayNow = 9_100, received = 10_200))))
    }
}
