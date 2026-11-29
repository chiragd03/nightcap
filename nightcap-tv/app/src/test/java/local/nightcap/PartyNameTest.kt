package local.nightcap

import org.junit.Assert.assertEquals
import org.junit.Test

class PartyNameTest {
    @Test fun shortNamesStayAsTheyAre() {
        assertEquals("Sam", shortName("Sam"))
        assertEquals("Fourteen chars", shortName(" Fourteen chars "))
    }

    @Test fun longNamesAreCutWithAnEllipsis() {
        assertEquals("Christopher A…", shortName("Christopher Alexander Fernandes"))
        // (Not left ending in a space before the "…".)
        assertEquals("Christopher…", shortName("Christopher  Alexander"))
        // (Letters, not UTF-16 halves: an emoji isn't split.)
        assertEquals("😀😀😀😀😀😀😀😀😀😀😀😀😀…", shortName("😀".repeat(20)))
    }
}
