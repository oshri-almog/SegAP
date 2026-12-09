package com.oshri.multihotspot

import com.oshri.multihotspot.rc32.Rc32Clients
import com.oshri.multihotspot.rc32.Rc32Status
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The RC32's link readings: each radio's signals in /api/status, and the link fields of /api/clients. */
class Rc32LinkFieldsTest {

    private fun status(halow: String) = Rc32Status.parse("""{"sys":{"fw":"1.6.0"},"usb":{"mode":"lan"},"halow":$halow}""")!!.halow

    @Test fun accessPointStations() {
        val h = status(
            """{"mode":"ap","bssid":"7A:72:64:ED:DD:C4","clients":[
               {"mac":"78:72:64:ED:DD:60","aid":1,"state":"authorized","rssi":-58,"noise":-91,"bw":2,"last_seen_ms":120},
               {"mac":"78:72:64:ED:DD:61","aid":2,"state":"associated","last_seen_ms":4000}]}""",
        )
        assertEquals(2, h.stations)
        assertEquals(0, h.peers)
        assertEquals("7A:72:64:ED:DD:C4", h.bssid)
        assertEquals(-58, h.clientRssi("78:72:64:ed:dd:60"))
        assertEquals(120L, h.clients[0].lastSeenMs)
        // No signal reading for it (mmipal failed): unknown, still a station.
        assertNull(h.clientRssi("78:72:64:ED:DD:61"))
        assertNull(h.clientRssi("00:00:00:00:00:00"))
    }

    @Test fun stationAndMesh() {
        val sta = status("""{"mode":"sta","connected":true,"bssid":"7A:72:64:ED:DD:C4","rssi":-71,"noise":-92}""")
        assertEquals(-71, sta.rssi)
        assertEquals("7A:72:64:ED:DD:C4", sta.bssid)
        assertEquals(0, sta.stations)

        val mesh = status(
            """{"mode":"mesh_point","peers":[{"mac":"7A:72:64:00:00:01","rssi":-64,"rx_bytes":1000,"tx_ok":500,"tx_fail":12},{"mac":"7A:72:64:00:00:02"}]}""",
        )
        assertEquals(2, mesh.peers)
        assertEquals(-64, mesh.peerRssi("7a:72:64:00:00:01"))
        assertEquals(500L, mesh.meshPeers[0].txOk)
        assertEquals(12L, mesh.meshPeers[0].txFail)
        assertNull(mesh.meshPeers[1].rssi)
        assertNull(mesh.meshPeers[1].txFail)
    }

    @Test fun olderStatusHasNoneOfIt() {
        val h = status("""{"mode":"ap"}""")
        assertEquals(0, h.stations)
        assertEquals(0, h.peers)
        assertEquals("", h.bssid)
        // No halow object at all.
        val none = Rc32Status.parse("""{"sys":{"fw":"1.5.0"},"usb":{"mode":"off"}}""")!!.halow
        assertEquals(0, none.stations)
        assertNull(none.rssi)
    }

    @Test fun clientsLinkFields() {
        val k = Rc32Clients.parse(
            """{"self":"a","share":true,"units":[
                {"name":"a","ip":"10.48.2.2","mac":"","parent":"","self":true,"age_s":0},
                {"name":"b","ip":"192.168.150.100","mac":"78:72:64:00:00:0B","parent":"a","age_s":4,"up_rssi":-61,"up_rtt_ms":0,"up_loss":20,"up_age_s":7},
                {"name":"c","ip":"192.168.150.101","mac":"78:72:64:00:00:0C","parent":"a","age_s":4,"up_rssi":null,"up_rtt_ms":null,"up_loss":100,"up_age_s":2}],
               "devices":[
                {"mac":"78:72:64:00:00:0B","iface":"halow","rssi":-58,"unit":"a","kind":"router","rtt_ms":5,"loss":0},
                {"mac":"CC:00:00:00:00:01","iface":"eth","unit":"b","rtt_ms":null,"loss":100},
                {"mac":"CC:00:00:00:00:02","iface":"wifi","rssi":-50,"unit":"b"}]}""",
        )!!
        val (a, b, c) = k.units
        // The top unit, and older firmware: no up_* keys.
        assertNull(a.upRssi)
        assertNull(a.upRttMs)
        assertNull(a.upLoss)
        assertNull(a.upAgeS)
        assertEquals(-61, b.upRssi)
        assertEquals(0, b.upRttMs)
        assertEquals(20, b.upLoss)
        assertEquals(7L, b.upAgeS)
        assertNull(c.upRssi)
        assertNull(c.upRttMs)
        assertEquals(100, c.upLoss)

        assertEquals(5, k.devices[0].rttMs)
        assertEquals(0, k.devices[0].loss)
        assertNull(k.devices[1].rttMs)
        assertEquals(100, k.devices[1].loss)
        assertNull(k.devices[2].rttMs)
        assertNull(k.devices[2].loss)
    }
}
