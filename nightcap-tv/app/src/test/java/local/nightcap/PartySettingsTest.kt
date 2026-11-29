package local.nightcap

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The server's party settings, as the profile list sends them. */
class PartySettingsTest {
    private fun relay(url: String, name: String? = "Our relay", home: Boolean = false, relayId: String? = null) =
        JSONObject().put("url", url).put("name", name ?: JSONObject.NULL).put("home", home).apply { relayId?.let { put("relayId", it) } }

    private fun party(vararg extra: Pair<String, Any>) = JSONObject()
        .put("host", relay("https://nightcap-party.someone.workers.dev", relayId = "k3x9"))
        .put("join", JSONArray().put(relay("http://192.168.1.10:8787", "Home relay", home = true)))
        .put("countdownSeconds", 3).put("jumpWaitSeconds", 6).put("stallWaitSeconds", 20).put("behindSeconds", 3).put("joinGiveUpSeconds", 45)
        .put("goodMatchSeconds", 60)
        .apply { extra.forEach { (k, v) -> put(k, v) } }

    @Test fun theRelaysAndTimingsAreRead() {
        assertEquals(Party.Settings(
            Party.Relay("https://nightcap-party.someone.workers.dev", "Our relay", false, "k3x9"),
            listOf(Party.Relay("http://192.168.1.10:8787", "Home relay", true)),
            Party.Timings(3_000, 6_000, 20_000, 3_000, 45_000, 60_000)), Profiles.partySettingsOf(party()))
        assertEquals(8_000L, Profiles.partySettingsOf(party("behindSeconds" to 8))!!.timings.behindMs)
    }

    @Test fun noServerRelayIsJoinOnly() {
        val s = Profiles.partySettingsOf(party("host" to JSONObject.NULL))!!
        assertNull(s.host)
        assertEquals(listOf("http://192.168.1.10:8787"), s.relays.map { it.url })
        val none = Profiles.partySettingsOf(party("host" to JSONObject.NULL, "join" to JSONArray()))!!
        assertEquals(emptyList<Party.Relay>(), none.relays)
    }

    @Test fun anAddressFailingTheCheckIsLeftOut() {
        assertNull(Profiles.partySettingsOf(party("host" to relay("http://relay.example.com")))!!.host)
        val s = Profiles.partySettingsOf(party("join" to JSONArray().put(relay("http://127.0.0.1:8787")).put(relay("https://party.example.com"))
            .put(relay("https://localhost")).put("not an object")))!!
        assertEquals(listOf("https://party.example.com"), s.join.map { it.url })
    }

    @Test fun homeComesFromTheCheckNotTheServer() {
        val s = Profiles.partySettingsOf(party("host" to relay("https://party.example.com", home = true),
            "join" to JSONArray().put(relay("http://10.0.0.2:8787", home = false))))!!
        assertEquals(false, s.host!!.home)
        assertEquals(true, s.join.single().home)
    }

    @Test fun aNamelessRelayIsCalledByItsAddress() {
        assertEquals("party.example.com", Profiles.partySettingsOf(party("host" to relay("https://party.example.com", name = null)))!!.host!!.name)
        assertEquals("192.168.1.10:8787", Profiles.partySettingsOf(party("host" to relay("http://192.168.1.10:8787", name = "")))!!.host!!.name)
    }

    @Test fun theServersOwnOrARepeatIsntJoinedTwice() {
        val s = Profiles.partySettingsOf(party("join" to JSONArray().put(relay("https://nightcap-party.someone.workers.dev"))
            .put(relay("https://party.example.com")).put(relay("https://party.example.com", "Again"))))!!
        assertEquals(listOf("https://party.example.com"), s.join.map { it.url })
    }

    @Test fun oneMissingOrBadTimingIsNoParties() {
        assertNull(Profiles.partySettingsOf(party().apply { remove("stallWaitSeconds") }))
        assertNull(Profiles.partySettingsOf(party("countdownSeconds" to 0)))
        assertNull(Profiles.partySettingsOf(party("jumpWaitSeconds" to "soon")))
    }
}
