package com.oshri.multihotspot

import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.mgmt.MgmtProtocol
import com.oshri.multihotspot.model.Addressing
import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.model.Validation
import com.oshri.multihotspot.model.normalized
import com.oshri.multihotspot.model.shizukuView
import com.oshri.multihotspot.model.suggestNewGroup
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The management server's address plan on the phone: kept as sent, and where new networks take their subnets. */
class AddressingTest {

    private val plain = HotspotConfig.default()
    private val block = Addressing(managed = true, block = "10.192.8.0/21", prefix = 24)
    private val managed = plain.copy(addressing = block)

    private fun read(addressing: Any): HotspotConfig = ConfigStore.fromJson(ConfigStore.toJson(plain).put("addressing", addressing))

    @Test fun theBlockComesBackAsItWasSaved() {
        val json = ConfigStore.toJson(managed)
        assertEquals(JSONObject("""{"managed":true,"block":"10.192.8.0/21","prefix":24}""").toMap(), json.getJSONObject("addressing").toMap())
        val back = ConfigStore.fromJson(JSONObject(json.toString()))
        assertEquals(managed, back)
        assertEquals(MgmtProtocol.configRev(managed), MgmtProtocol.configRev(back))
        assertNotEquals(MgmtProtocol.configRev(plain), MgmtProtocol.configRev(managed))
        // Kept next to an access policy share.
        val both = AclSamples.withAcl.copy(addressing = block)
        assertEquals(both, ConfigStore.fromJson(JSONObject(ConfigStore.toJson(both).toString())))
    }

    @Test fun aPhoneWithoutABlockKeepsItsRevision() {
        assertFalse(ConfigStore.toJson(plain).has("addressing"))
        val back = ConfigStore.fromJson(JSONObject(ConfigStore.toJson(plain).toString()))
        assertNull(back.addressing)
        assertEquals(MgmtProtocol.configRev(plain), MgmtProtocol.configRev(back))
    }

    @Test fun defaultsFillWhatTheServerLeftOut() {
        assertEquals(Addressing(false, "10.192.8.0/21", 24), read(JSONObject().put("block", "10.192.8.0/21")).addressing)
        assertEquals(Addressing(true, "10.192.0.0/16", 20), read(JSONObject().put("managed", true).put("block", "10.192.0.0/16").put("prefix", 20)).addressing)
    }

    @Test fun aMalformedBlockIsDroppedNeverTheConfig() {
        listOf<Any>(
            5, "10.192.8.0/21", JSONObject(),
            JSONObject().put("managed", "yes").put("block", "10.192.8.0/21"),
            JSONObject().put("managed", true).put("block", "10.192.8.0/33"),
            JSONObject().put("managed", true).put("block", "nope"),
            JSONObject().put("managed", true).put("block", 10),
            JSONObject().put("managed", true).put("block", "8.8.8.0/21"), // not private: no gateway could be there
            JSONObject().put("managed", true).put("block", "10.192.8.0/21").put("prefix", 28), // .100-.200 don't fit
            JSONObject().put("managed", true).put("block", "10.192.8.0/21").put("prefix", 20), // wider than the block
            JSONObject().put("managed", true).put("block", "10.192.8.0/21").put("prefix", "24"),
            JSONObject().put("managed", true).put("block", "10.0.0.0/4"),
        ).forEach { bad ->
            val c = read(bad)
            assertNull(bad.toString(), c.addressing)
            assertEquals(bad.toString(), plain, c)
        }
    }

    @Test fun theBlockNeverAsksForApply() {
        assertEquals(plain.normalized(), managed.normalized())
        assertEquals(plain.shizukuView(), managed.shizukuView())
    }

    @Test fun aNewNetworkTakesTheFirstFreeSubnetOfTheBlock() {
        // The default networks (192.168.10/20) are outside the block: the block's first /24.
        managed.suggestNewGroup("Kids").let {
            assertEquals("10.192.8.1", it.gateway); assertEquals(24, it.prefix)
            assertEquals("10.192.8.100", it.dhcpStart); assertEquals("10.192.8.200", it.dhcpEnd)
            assertEquals("10.192.8.0/24", it.networkCidr)
            assertEquals(emptyList<String>(), Validation.group(it))
            assertEquals("g3", it.id)
        }
        // Used subnets are skipped: networks (also switched off) and USB links with the networks behind their boards.
        val g = plain.groups[0]
        fun net(id: String, third: Int, enabled: Boolean = true) = g.copy(
            id = id, name = id, password = "password-$id", gateway = "10.192.$third.1",
            dhcpStart = "10.192.$third.100", dhcpEnd = "10.192.$third.200", enabled = enabled,
        )
        val busy = managed.copy(
            groups = listOf(net("g1", 8), net("g2", 9, enabled = false)),
            usbLinks = listOf(UsbLink(id = "u1", name = "Roof", serial = "A1B2C3D4E5F6", mode = UsbLinkMode.PHONE_ROUTER,
                gateway = "10.48.1.1", peerIp = "10.48.1.2", remoteSubnets = listOf("10.192.10.0/24"))),
        )
        assertEquals("10.192.11.1", busy.suggestNewGroup("Kids").gateway)
        // A network the server sized /23 covers two of the block's /24s.
        val wide = managed.copy(groups = listOf(net("g1", 8).copy(prefix = 23)))
        assertEquals("10.192.10.1", wide.suggestNewGroup("Kids").gateway)
        // A full block (or no managed block): today's defaults (192.168.N.0/24, N not a third octet in use).
        val full = managed.copy(groups = (8..15).map { net("g$it", it) })
        assertEquals("192.168.20.1", full.suggestNewGroup("Kids").gateway)
        assertEquals("192.168.30.1", plain.suggestNewGroup("Kids").gateway)
        assertEquals("192.168.30.1", managed.copy(addressing = block.copy(managed = false)).suggestNewGroup("Kids").gateway)
    }

    @Test fun aBlockOfOtherSizes() {
        assertEquals(listOf("10.192.0.0/16", "10.193.0.0/16"), Addressing(true, "10.192.0.0/15", 16).subnets().map { (n, p) -> "${com.oshri.multihotspot.model.Ipv4.format(n)}/$p" }.toList())
        assertEquals(8, block.subnets().count())
        // An address inside the block names the block.
        assertEquals("10.192.8.0", com.oshri.multihotspot.model.Ipv4.format(Addressing(true, "10.192.9.7/21").subnets().first().first))
        val g: Group = plain.copy(addressing = Addressing(true, "10.192.0.0/15", 16)).suggestNewGroup("Big")
        assertEquals(listOf("10.192.0.1", "16", "10.192.0.100", "10.192.0.200"), listOf(g.gateway, g.prefix.toString(), g.dhcpStart, g.dhcpEnd))
    }

    @Test fun theHelloAnnouncesTheCapability() {
        assertTrue(MgmtProtocol.CAPS.contains("addressing"))
    }
}
