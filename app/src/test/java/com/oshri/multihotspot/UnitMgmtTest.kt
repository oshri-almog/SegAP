package com.oshri.multihotspot

import com.oshri.multihotspot.engine.UsbDevice
import com.oshri.multihotspot.engine.UsbLinkStatus
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.netmap.NetworkMap
import com.oshri.multihotspot.rc32.MgmtState
import com.oshri.multihotspot.rc32.Rc32Clients
import com.oshri.multihotspot.rc32.Rc32State
import com.oshri.multihotspot.rc32.Rc32Status
import com.oshri.multihotspot.rc32.Rc32Unit
import com.oshri.multihotspot.rc32.UnitMgmt
import com.oshri.multihotspot.rc32.factoryMac
import com.oshri.multihotspot.rc32.unitMgmt
import com.oshri.multihotspot.ui.MANAGE_ON_SERVER
import com.oshri.multihotspot.ui.deviceText
import com.oshri.multihotspot.ui.serverUnitUrl
import com.oshri.multihotspot.ui.unitMgmtTag
import com.oshri.multihotspot.ui.unitMgmtText
import com.oshri.multihotspot.ui.usbUnitsMgmtTag
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The units' signed management on the app's screens (A10): SegAP holds no keys, so it shows each unit's state (from its
 * /api/clients record, `mg` and `fm`, or its own status) and opens its page on the management server. Fictional data.
 */
class UnitMgmtTest {

    private val clientsJson = """
        {"self":"rc32-0042","share":true,"units":[
         {"name":"rc32-0042","ip":"10.48.2.2","mac":"","parent":"","fw":"1.10.0","self":true,"age_s":0,"fm":"0E5EA1000042","mg":2},
         {"name":"mast-0043","ip":"192.168.150.100","mac":"0E:5E:A1:00:00:53","parent":"rc32-0042","fw":"1.9.0","self":false,"age_s":8,"fm":"0e5ea1000043","mg":1},
         {"name":"old-0044","ip":"192.168.150.101","mac":"0E:5E:A1:00:00:54","parent":"rc32-0042","fw":"1.8.1","self":false,"age_s":8},
         {"name":"odd-0045","ip":"192.168.150.102","mac":"","parent":"rc32-0042","fw":"1.9.0","self":false,"fm":"nope","mg":7}],
        "devices":[
         {"mac":"0E:5E:A1:00:00:53","ip":"192.168.150.100","iface":"halow","host":"mast-0043","rssi":-40,"unit":"rc32-0042","kind":"router","active":true,"local":true}]}
    """.trimIndent()

    private fun status(mgmt: String?) = Rc32Status.parse(
        """{"sys":{"fw":"1.10.0","hostname":"rc32-0042","board":"rc32","caps":${if (mgmt != null) """{"mgmt":{"api":1,"mask":true}}""" else "{}"}
            ${if (mgmt != null) ""","mgmt":$mgmt""" else ""}},"usb":{"mode":"wan"},"halow":{"mode":"ap"}}""",
    )!!

    @Test fun clientsRecordsCarryTheFactoryMacAndTheManagementState() {
        val units = Rc32Clients.parse(JSONObject(clientsJson)).units
        assertEquals("0E:5E:A1:00:00:42", units[0].fm)
        assertEquals(2, units[0].mg)
        assertEquals("0E:5E:A1:00:00:43", units[1].fm)
        assertEquals(1, units[1].mg)
        assertNull(units[2].fm)
        assertNull(units[2].mg)
        assertNull(units[3].fm)
        assertNull(units[3].mg)
        assertEquals("0E:5E:A1:00:00:42", factoryMac("0e-5e-a1-00-00-42"))
        assertNull(factoryMac("0E5EA10000"))
    }

    @Test fun theStateComesFromTheUnitsOwnStatusFirst() {
        val units = Rc32Clients.parse(JSONObject(clientsJson)).units
        // a board's own status wins over what a record says
        assertEquals(UnitMgmt(MgmtState.CAPABLE, "0E:5E:A1:00:00:42"), unitMgmt(units[0], status("""{"paired":false,"fm":"0E5EA1000042"}""")))
        assertEquals(MgmtState.PAIRED, unitMgmt(units[1], status("""{"paired":true}"""))?.state)
        // paired not reported: the record, else "can be paired"
        assertEquals(MgmtState.PAIRED, unitMgmt(units[0], status("{}"))?.state)
        assertEquals(MgmtState.CAPABLE, unitMgmt(Rc32Unit("x", "", "", "", "", false, null), status("{}"))?.state)
        // a status without caps.mgmt: before 1.9
        assertEquals(MgmtState.NONE, unitMgmt(units[2], status(null))?.state)
        // only the record
        assertEquals(UnitMgmt(MgmtState.CAPABLE, "0E:5E:A1:00:00:43"), unitMgmt(units[1], null))
        // nothing known; the RC32's serial as its factory MAC
        assertNull(unitMgmt(units[2], null))
        assertEquals("0E:5E:A1:00:00:44", unitMgmt(units[2], status(null), "0E5EA1000044")?.fm)
    }

    @Test fun whatTheScreensSay() {
        assertEquals("paired with a management server", unitMgmtText(UnitMgmt(MgmtState.PAIRED, null)))
        assertTrue(unitMgmtText(UnitMgmt(MgmtState.CAPABLE, null)).startsWith("can be paired (HaLowRouter 1.9)"))
        assertTrue(unitMgmtText(UnitMgmt(MgmtState.NONE, null)).contains("before HaLowRouter 1.9"))
        assertEquals("paired", unitMgmtTag(UnitMgmt(MgmtState.PAIRED, null)))
        assertEquals("not paired", unitMgmtTag(UnitMgmt(MgmtState.CAPABLE, null)))
        assertNull(unitMgmtTag(UnitMgmt(MgmtState.NONE, null)))
        assertEquals("Units: 2 paired, 1 not paired", usbUnitsMgmtTag(listOf(UnitMgmt(MgmtState.PAIRED, null), null, UnitMgmt(MgmtState.PAIRED, null), UnitMgmt(MgmtState.CAPABLE, null))))
        assertNull(usbUnitsMgmtTag(listOf(UnitMgmt(MgmtState.NONE, null), null)))
        assertEquals("Manage on the server", MANAGE_ON_SERVER)
        assertEquals("https://segap-mgmt.example.ts.net/nodes?q=0E%3A5E%3AA1%3A00%3A00%3A43", serverUnitUrl("https://segap-mgmt.example.ts.net/", "0E:5E:A1:00:00:43"))
    }

    @Test fun theMapShowsEachUnitsManagement() {
        val link = UsbLink(id = "u1", name = "RC32 0042", serial = "0E5EA1000042", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.2.1", peerIp = "10.48.2.2")
        val config = HotspotConfig(ssid = "Test", channel = 6, bssid = "02:00:00:00:00:01", groups = emptyList(), usbLinks = listOf(link))
        val usb = UsbStatus(
            running = true,
            devices = listOf(UsbDevice("0E5EA1000042", "usb0", "0e:5e:a1:00:00:41", "1.10.0", UsbDevice.PID_NETWORK, "ttyACM0")),
            links = listOf(UsbLinkStatus("u1", "up", "usb0", "10.48.2.1", "10.48.2.2", 24, null, null, null)),
        )
        val now = 1_766_000_000_000L
        val rc32 = mapOf("u1" to Rc32State(statusAt = now, status = status("""{"paired":true,"kid":"1cef34fc577dad9f","fm":"0E5EA1000042"}"""),
            clientsAt = now, clients = Rc32Clients.parse(JSONObject(clientsJson))))
        val m = NetworkMap.build(config, emptyList(), false, gatewaysKnown = true, usb = usb, rc32 = rc32, upstream = null, phoneName = "Phone", probes = emptyMap(), nowMs = now)
        val board = m.nodes.first { it.name == "rc32-0042" }
        assertEquals(UnitMgmt(MgmtState.PAIRED, "0E:5E:A1:00:00:42"), board.mgmt)
        val mast = m.nodes.first { it.name == "mast-0043" }
        assertEquals(UnitMgmt(MgmtState.CAPABLE, "0E:5E:A1:00:00:43"), mast.mgmt)
        assertNull(m.nodes.first { it.name == "old-0044" }.mgmt)
        val text = deviceText(mast, m)
        assertTrue(text, text.contains("Management: can be paired"))
        assertTrue(text, text.contains("Factory MAC: 0E:5E:A1:00:00:43"))
    }
}
