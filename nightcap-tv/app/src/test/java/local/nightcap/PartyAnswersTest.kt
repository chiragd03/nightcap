package local.nightcap

import local.nightcap.PartyAnswers.Decision
import local.nightcap.PartyAnswers.Lookup
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The server's ticket, the relay's room and code answers, and how a join over several relays is decided. */
class PartyAnswersTest {
    private val room = "0123456789abcdef0123456789abcdef"

    @Test fun aTicketIsRead() {
        val t = PartyAnswers.ticketOf("""{"ticket":"v1.k.r.1.h.n.s","expiresAt":1767225600000,
            "relay":{"url":"https://nightcap-party.someone.workers.dev","name":"Our relay","home":false,"relayId":"k3x9"}}""")!!
        assertEquals("v1.k.r.1.h.n.s", t.ticket)
        assertEquals(1767225600000L, t.expiresAt)
        assertEquals(Party.Relay("https://nightcap-party.someone.workers.dev", "Our relay", false, "k3x9"), t.relay)
        // (A home relay's ticket.)
        assertEquals(true, PartyAnswers.ticketOf("""{"ticket":"x","expiresAt":1,"relay":{"url":"http://192.168.1.10:8787","name":"Home"}}""")!!.relay.home)
    }

    @Test fun aBadTicketAnswerIsNone() {
        assertNull(PartyAnswers.ticketOf("not json"))
        assertNull(PartyAnswers.ticketOf("""{"ticket":"","relay":{"url":"https://party.example.com"}}"""))
        assertNull(PartyAnswers.ticketOf("""{"ticket":"a b","relay":{"url":"https://party.example.com"}}"""))
        assertNull(PartyAnswers.ticketOf("""{"ticket":"x"}"""))
        // (Its relay fails the TV's check.)
        assertNull(PartyAnswers.ticketOf("""{"ticket":"x","relay":{"url":"http://127.0.0.1:8787"}}"""))
    }

    @Test fun whyNoTicket() {
        assertEquals(Party.Problem.NO_PARTIES, PartyAnswers.ticketProblem(503, """{"error":"not_setup"}"""))
        assertEquals(Party.Problem.BUSY, PartyAnswers.ticketProblem(503, "Service Unavailable"))
        assertEquals(Party.Problem.TOO_MANY, PartyAnswers.ticketProblem(429, """{"error":"Too many"}"""))
        assertEquals(Party.Problem.SERVER, PartyAnswers.ticketProblem(500, ""))
        assertEquals(Party.Problem.SERVER, PartyAnswers.ticketProblem(401, """{"error":"unknown device"}"""))
    }

    @Test fun aRoomIsRead() {
        assertEquals(PartyAnswers.Made(room, "123456", "tok"), PartyAnswers.roomOf("""{"roomId":"$room","hostToken":"tok","code":"123456"}"""))
        assertNull(PartyAnswers.roomOf("""{"roomId":"ABC","hostToken":"tok","code":"123456"}"""))
        assertNull(PartyAnswers.roomOf("""{"roomId":"$room","hostToken":"tok","code":"12345"}"""))
        assertNull(PartyAnswers.roomOf("""{"roomId":"$room","code":"123456"}"""))
        assertNull(PartyAnswers.roomOf("<html>"))
    }

    @Test fun whyNoRoom() {
        // (The relay's own not_setup is its setup, not this server's.)
        assertEquals(Party.Problem.SERVER, PartyAnswers.roomProblem(503, """{"error":"not_setup"}"""))
        assertEquals(Party.Problem.SERVER, PartyAnswers.roomProblem(401, """{"error":"ticket"}"""))
        assertEquals(Party.Problem.SERVER, PartyAnswers.roomProblem(401, """{"error":"ticket_time"}"""))
        assertEquals(Party.Problem.TOO_MANY, PartyAnswers.roomProblem(429, """{"error":"too_many"}"""))
        assertEquals(Party.Problem.BUSY, PartyAnswers.roomProblem(503, """{"error":"busy"}"""))
        assertEquals(Party.Problem.SERVER, PartyAnswers.roomProblem(503, """{"error":"settings"}"""))
        assertEquals(Party.Problem.SERVER, PartyAnswers.roomProblem(500, """{"error":"failed"}"""))
        // (A tunnel's own error page: the relay behind it isn't answering.)
        assertEquals(Party.Problem.UNREACHABLE, PartyAnswers.roomProblem(530, "<html>error 1033</html>"))
        assertEquals(Party.Problem.UNREACHABLE, PartyAnswers.roomProblem(502, "Bad gateway"))
    }

    @Test fun aCodeAnswerIsRead() {
        assertEquals(Lookup.Found(room), PartyAnswers.lookupOf(200, """{"roomId":"$room"}"""))
        // (An answer that isn't a room is ignored: as not there.)
        assertEquals(Lookup.NotFound, PartyAnswers.lookupOf(200, """{"roomId":"${room.uppercase()}"}"""))
        assertEquals(Lookup.NotFound, PartyAnswers.lookupOf(200, """{"roomId":"abc"}"""))
        assertEquals(Lookup.NotFound, PartyAnswers.lookupOf(200, "<html>"))
        assertEquals(Lookup.NotFound, PartyAnswers.lookupOf(404, """{"error":"not_found"}"""))
        assertEquals(Lookup.TooMany, PartyAnswers.lookupOf(429, """{"error":"too_many"}"""))
        assertEquals(Lookup.Busy, PartyAnswers.lookupOf(429, """{"error":"busy"}"""))
        assertEquals(Lookup.Failed, PartyAnswers.lookupOf(503, """{"error":"settings"}"""))
        assertEquals(Lookup.NoAnswer, PartyAnswers.lookupOf(502, "Bad gateway"))
    }

    @Test fun theFirstRelayWithTheRoomIsJoined() {
        val other = "fedcba9876543210fedcba9876543210"
        assertEquals(Decision.Join(2, room), PartyAnswers.decide(listOf(1 to Lookup.NotFound, 2 to Lookup.Found(room)), 3))
        // (In the order they came, not the relays' order.)
        assertEquals(Decision.Join(2, room), PartyAnswers.decide(listOf(2 to Lookup.Found(room), 0 to Lookup.Found(other)), 3))
        // (An invalid answer counted as not there: still waiting for the rest.)
        assertEquals(Decision.Wait, PartyAnswers.decide(listOf(0 to PartyAnswers.lookupOf(200, """{"roomId":"nope"}""")), 2))
        assertEquals(Decision.Join(1, room), PartyAnswers.decide(listOf(0 to PartyAnswers.lookupOf(200, "{}"), 1 to PartyAnswers.lookupOf(200, """{"roomId":"$room"}""")), 2))
    }

    @Test fun nowhereSaysWhy() {
        assertEquals(Decision.Fail(Party.Problem.NOT_FOUND), PartyAnswers.decide(listOf(0 to Lookup.NotFound, 1 to Lookup.NotFound), 2))
        assertEquals(Decision.Fail(Party.Problem.WRONG_CODES), PartyAnswers.decide(listOf(0 to Lookup.NotFound, 1 to Lookup.TooMany), 2))
        assertEquals(Decision.Fail(Party.Problem.BUSY), PartyAnswers.decide(listOf(0 to Lookup.Busy, 1 to Lookup.NoAnswer), 2))
        // (Not on the relays that answered, the rest silent (a moved quick tunnel): not found, with its hint.)
        assertEquals(Decision.Fail(Party.Problem.NOT_FOUND), PartyAnswers.decide(listOf(0 to Lookup.NotFound, 1 to Lookup.NoAnswer), 2))
        assertEquals(Decision.Fail(Party.Problem.SERVER), PartyAnswers.decide(listOf(0 to Lookup.Failed, 1 to Lookup.NoAnswer), 2))
        assertEquals(Decision.Fail(Party.Problem.SERVER), PartyAnswers.decide(listOf(0 to Lookup.NotFound, 1 to Lookup.Failed), 2))
        // (No relay answered: the TV's own connection says why.)
        assertEquals(Decision.Fail(null), PartyAnswers.decide(listOf(0 to Lookup.NoAnswer, 1 to Lookup.NoAnswer), 2))
    }
}
