package local.nightcap

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** The TV's safety check of relay addresses, on the cases the server tests with too
 *  (nightcap-server/tests/party_addresses.json, read where it is). */
class PartyAddressTest {
    private val cases: JSONObject by lazy {
        val f = listOf("../../nightcap-server/tests/party_addresses.json", "../nightcap-server/tests/party_addresses.json")
            .map(::File).firstOrNull { it.isFile } ?: error("party_addresses.json not found from ${File(".").absolutePath}")
        JSONObject(f.readText())
    }

    @Test fun acceptedAsTheyAreWithHome() {
        val a = cases.getJSONArray("accept")
        assertTrue(a.length() > 0)
        for (i in 0 until a.length()) {
            val c = a.getJSONObject(i)
            assertEquals(c.getString("url"), c.getBoolean("home"), PartyAddress.home(c.getString("url")))
        }
    }

    @Test fun theServersOneFormIsAccepted() {
        val a = cases.getJSONArray("normalise")
        for (i in 0 until a.length()) {
            val c = a.getJSONObject(i)
            assertEquals(c.getString("url"), c.getBoolean("home"), PartyAddress.home(c.getString("url")))
        }
    }

    @Test fun theSafetyCasesAreRefused() {
        val a = cases.getJSONArray("refuse")
        var n = 0
        for (i in 0 until a.length()) {
            val c = a.getJSONObject(i)
            if (!c.getBoolean("safety")) continue
            n++
            assertNull(c.getString("text"), PartyAddress.home(c.getString("text")))
        }
        assertTrue(n > 40)
    }

    @Test fun portsAndSchemes() {
        assertEquals(false, PartyAddress.home("https://party.example.com:65535"))
        assertEquals(false, PartyAddress.home("https://party.example.com:1"))
        assertNull(PartyAddress.home("https://party.example.com/"))
        assertNull(PartyAddress.home("HTTPS://party.example.com"))
        assertNull(PartyAddress.home("http://[fd00::1:2:3:4:5:6:7:8]"))
        assertNull(PartyAddress.home("http://[fd::1]"))
        assertEquals(true, PartyAddress.home("http://[fd12:3456:789a:1:2:3:4:5]:8787"))
    }
}
