package com.oshri.multihotspot

import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.engine.TsKeyLogin
import com.oshri.multihotspot.engine.WifiMac
import com.oshri.multihotspot.mgmt.MgmtProtocol
import com.oshri.multihotspot.mgmt.Telemetry
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.EngineStatus
import com.oshri.multihotspot.model.HotspotConfig
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The phone's part of SegAP's Tailscale machine naming (server/NODE-NAMING.md): its MAC, its networks' nodes. */
class TsNodeTest {

    // ---- the Wi-Fi MAC (hello device.mac)

    @Test fun theFactoryMacComesFromTheMostReliablePlace() {
        // Samsung's EFS copy first (uppercase there), then the bootloader's property, Qualcomm's file, wlan0.
        assertEquals("0c:5e:a1:00:4f:2a", WifiMac.parse("efs 0C:5E:A1:00:4F:2A\nprop 00:11:22:33:44:55\nsys 00:aa:bb:cc:dd:ee\n"))
        assertEquals("00:11:22:33:44:55", WifiMac.parse("prop 00:11:22:33:44:55\nsys 00:aa:bb:cc:dd:ee\n"))
        assertEquals("00:11:22:aa:bb:cc", WifiMac.parse("qcom 001122AABBCC\nsys 00:aa:bb:cc:dd:ee\n"))
        assertEquals("00:aa:bb:cc:dd:ee", WifiMac.parse("sys 00:aa:bb:cc:dd:ee\n"))
    }

    @Test fun randomizedAndPlaceholderMacsAreNotThePhones() {
        // wlan0 connected with a private (randomized) MAC: locally administered.
        assertNull(WifiMac.parse("sys da:a1:19:2b:3c:4d\n"))
        assertNull(WifiMac.parse("sys 02:00:00:00:00:00\n"))
        // Multicast, all zeros, all ones, garbage, nothing.
        assertNull(WifiMac.normalize("01:00:5e:00:00:01"))
        assertNull(WifiMac.normalize("00:00:00:00:00:00"))
        assertNull(WifiMac.normalize("ff:ff:ff:ff:ff:ff"))
        assertNull(WifiMac.normalize("not a mac"))
        assertNull(WifiMac.parse(""))
        // A placeholder in a better place gives way to the real one in a worse one.
        assertEquals("00:aa:bb:cc:dd:ee", WifiMac.parse("efs 00:00:00:00:00:00\nprop 02:1a:11:00:00:01\nsys 00:aa:bb:cc:dd:ee\n"))
        assertEquals("00:aa:bb:cc:dd:ee", WifiMac.normalize("00-AA-BB-CC-DD-EE"))
    }

    @Test fun helloCarriesTheMacOnlyWhenKnown() {
        val d = MgmtProtocol.Device("Field S10", "SM-G973F", "12", "1.6", 6, true, mac = "0C:5E:A1:00:4F:2A")
        assertEquals("0c:5e:a1:00:4f:2a", MgmtProtocol.hello(1, d, "rev").getJSONObject("device").getString("mac"))
        assertFalse(MgmtProtocol.hello(1, d.copy(mac = null), "rev").getJSONObject("device").has("mac"))
        // Never a randomized one, and not at enrollment (hello is the documented place).
        assertFalse(MgmtProtocol.hello(1, d.copy(mac = "da:a1:19:2b:3c:4d"), "rev").getJSONObject("device").has("mac"))
        assertFalse(MgmtProtocol.enrollBody("K7Q2-M9XD", d).getJSONObject("device").has("mac"))
        assertTrue(MgmtProtocol.CAPS.contains("tailscale-nodes"))
    }

    // ---- the key login

    @Test fun theKeyLoginCommandNamesTheKeysFileNeverTheKey() {
        val cmd = TsKeyLogin.command("/data/user/0/x/files/mh_engine.sh", "g1", "/data/user/0/x/files/tskey-1", "segap-s10-4f2a-home")
        assertEquals("sh '/data/user/0/x/files/mh_engine.sh' ts-authkey 'g1' '/data/user/0/x/files/tskey-1' 'segap-s10-4f2a-home'", cmd)
        assertEquals("sh 's' ts-authkey 'g1' 'f'", TsKeyLogin.command("s", "g1", "f", null))
        assertTrue(TsKeyLogin.keyOk("tskey-auth-kQ7a1b2c3CNTRL-Zx9y8w7v6u5"))
        assertFalse(TsKeyLogin.keyOk("tskey-auth-k Q7"))
        assertFalse(TsKeyLogin.keyOk("hunter2"))
        assertTrue(TsKeyLogin.hostnameOk("segap-s10-4f2a-home"))
        assertFalse(TsKeyLogin.hostnameOk("segap-home-"))
        assertFalse(TsKeyLogin.hostnameOk("Segap"))
    }

    @Test fun theEnginesAnswerBecomesTheOps() {
        val key = "tskey-auth-kQ7a1b2c3CNTRL-Zx9y8w7v6u5"
        TsKeyLogin.parse(0, "TSSTATE=Running\nTSID=nTEST123\n", key).let {
            assertTrue(it.ok); assertEquals("Running", it.state); assertEquals("nTEST123", it.nodeId)
        }
        TsKeyLogin.parse(0, "TSSTATE=NeedsMachineAuth\n", key).let { assertTrue(it.ok); assertNull(it.nodeId) }
        TsKeyLogin.parse(1, "TSFAIL=failed Tailscale refused the login: invalid key $key\n", key).let {
            assertFalse(it.ok); assertEquals("failed", it.code)
            assertEquals("Tailscale refused the login: invalid key tskey-...", it.message)
        }
        assertEquals("unavailable", TsKeyLogin.parse(1, "TSFAIL=unavailable SegAP's Tailscale isn't installed on this phone\n", key).code)
        assertEquals("failed", TsKeyLogin.parse(1, "TSFAIL=weird something\n", key).code)
        assertEquals("timeout", TsKeyLogin.parse(-2, "\n(timed out)", key).code)
        assertEquals("failed", TsKeyLogin.parse(-1, "root shell error", key).code)
        assertEquals("tskey-... and tskey-...", TsKeyLogin.redact("$key and tskey-auth-other12345", key))
    }

    // ---- ts[] in the telemetry

    private val config = HotspotConfig.default().let { c ->
        c.copy(groups = c.groups.map {
            when (it.id) {
                "g1" -> it.copy(shareSubnet = true, exitNodeIp = "100.64.0.9", exitNodeName = "exit-1")
                else -> it.copy(shareSubnet = true)
            }
        })
    }

    private val running = EngineStatus.parse(
        """
        STATE=running
        TSBIN=1.104.1
        EXIT g1 active Running 100.64.0.9
        SUBNET g1 192.168.10.0/24 1 Running
        SUBNET g2 192.168.20.0/24 0 NeedsLogin
        TSNODE g1 Running nTEST123 100.101.1.7 segap-s10-4f2a-home 1
        TSNODE g2 NeedsLogin - - - -
        TSNODEURL g2 https://login.tailscale.com/a/abc123
        """.trimIndent()
    )

    @Test fun eachNetworksNodeIsReported() {
        val ts = Telemetry.ts(config, config, running, BackendKind.ROOT)
        assertEquals(2, ts.length())
        val g1 = ts.getJSONObject(0)
        assertEquals("g1", g1.getString("group"))
        assertEquals("Running", g1.getString("state"))
        assertEquals("nTEST123", g1.getString("nodeId"))
        assertEquals("segap-s10-4f2a-home", g1.getString("hostname"))
        assertEquals("100.101.1.7", g1.getString("ip"))
        assertTrue(g1.isNull("authUrl"))
        assertEquals(JSONObject("""{"ip":"100.64.0.9","name":"exit-1","online":true,"active":true}""").toMap(), g1.getJSONObject("exit").toMap())
        assertEquals(JSONObject("""{"cidr":"192.168.10.0/24","approved":true}""").toMap(), g1.getJSONObject("subnet").toMap())
        assertEquals("1.104.1", g1.getString("version"))
        val g2 = ts.getJSONObject(1)
        assertEquals("NeedsLogin", g2.getString("state"))
        assertTrue(g2.isNull("nodeId"))
        assertEquals("https://login.tailscale.com/a/abc123", g2.getString("authUrl"))
        assertTrue(g2.isNull("exit"))
        assertFalse(g2.getJSONObject("subnet").getBoolean("approved"))
        // In the report, every time (possibly empty).
        assertEquals(2, Telemetry.body(1, false, JSONObject(), emptyList(), null, ts).getJSONArray("ts").length())
    }

    @Test fun nodesOfAStoppedHotspotAndOfShizuku() {
        val off = EngineStatus.parse("STATE=stopped\nTSNODE g1 down nTEST123 100.101.1.7 segap-s10-4f2a-home -\n")
        Telemetry.ts(config, null, off, BackendKind.ROOT).getJSONObject(0).let {
            assertEquals("down", it.getString("state"))
            // Still the same machine: the server keeps it by its id.
            assertEquals("nTEST123", it.getString("nodeId"))
            assertEquals("the hotspot is off", it.getString("error"))
            assertTrue(it.getJSONObject("exit").isNull("online"))
            assertTrue(it.getJSONObject("subnet").isNull("approved"))
        }
        // The Shizuku engine runs no per-network nodes.
        assertEquals(0, Telemetry.ts(config, config, running, BackendKind.SHIZUKU).length())
        assertEquals(0, Telemetry.ts(config, config, EngineStatus(state = EngineState.RUNNING), BackendKind.ROOT).length())
    }
}
