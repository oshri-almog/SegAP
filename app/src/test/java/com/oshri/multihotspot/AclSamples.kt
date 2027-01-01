package com.oshri.multihotspot

import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.StaticLease
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import org.json.JSONObject

/** A phone and its share of the access policy, for the access policy's tests (AclTest, AclEngineTest). */
object AclSamples {
    const val PRINTER = "0e:5e:a1:00:00:10"
    const val PHONE = "0e:5e:a1:00:00:20"
    const val TV = "0e:5e:a1:00:00:30"

    /** Home: tailnet access, shared with the tailnet. Guest: no internet, no tailnet. Off: switched off. */
    val config: HotspotConfig = HotspotConfig.default().copy(
        groups = listOf(
            Group(
                id = "g1", name = "Home", password = "password-1", gateway = "192.168.10.1", prefix = 24,
                dhcpStart = "192.168.10.100", dhcpEnd = "192.168.10.200", tailscale = true, shareSubnet = true,
            ),
            Group(
                id = "g2", name = "Guest", password = "password-2", gateway = "192.168.20.1", prefix = 24,
                dhcpStart = "192.168.20.100", dhcpEnd = "192.168.20.200", internet = false, devicesSeeEachOther = false,
            ),
            Group(
                id = "g3", name = "Off", password = "password-3", gateway = "192.168.30.1", prefix = 24,
                dhcpStart = "192.168.30.100", dhcpEnd = "192.168.30.200", enabled = false,
            ),
        ),
        staticLeases = listOf(StaticLease(PRINTER, "g1", "192.168.10.50", "Printer")),
        usbLinks = listOf(
            UsbLink(
                id = "u1", name = "Roof", serial = "A1B2C3D4E5F6", mode = UsbLinkMode.PHONE_ROUTER, gateway = "10.48.1.1",
                prefix = 24, peerIp = "10.48.1.2", remoteSubnets = listOf("10.60.0.0/16"),
            ),
        ),
    )

    /** The share as the server sends it (ACCESS-POLICY.md "A device's share"). */
    val shareJson = """{"rev":"7.3f2a","rules":[
        {"id":"r1","action":"allow","src":[{"group":"g2"}],"dst":[{"group":"g1","mac":"$PRINTER","ip":"192.168.10.50"}],"proto":"tcp","ports":["631","9100"]},
        {"id":"r2","action":"allow","src":[{"group":"g2"}],"dst":[{"group":"g1","mac":"$PHONE"}],"proto":"tcp udp","ports":["8000-8100"]},
        {"id":"r3","action":"deny","src":[{"group":"g1"}],"dst":[{"internet":true}],"proto":"tcp","ports":["25"]},
        {"id":"r4","action":"deny","src":[{"group":"g2"}],"dst":[{"tailnet":"100.64.0.0/10"}]},
        {"id":"r5","action":"allow","src":[{"tailnet":"100.101.1.7/32"}],"dst":[{"group":"g1"}],"proto":"tcp","ports":["22"]},
        {"id":"r6","action":"allow","src":[{"group":"g2"}],"dst":[{"self":true}],"proto":"udp","ports":["53"]},
        {"id":"r7","action":"allow","src":[{"group":"g2"}],"dst":[{"cidr":"8.8.8.8"}],"proto":"udp","ports":["53"]},
        {"id":"r8","action":"deny","src":[{"group":"g1","mac":"$PHONE"}],"dst":[{"group":"g2"}],"proto":"icmp"},
        {"id":"r9","action":"allow","src":[{"group":"g1"}],"dst":[{"group":"g1","mac":"$PRINTER"}]},
        {"id":"r10","action":"allow","src":[{"group":"g2"}],"dst":[{"group":"g1","mac":"$TV"}]},
        {"id":"r11","action":"allow","src":[{"group":"g2"}],"dst":[{"link":"u1"}],"proto":"tcp","ports":["80"]},
        {"id":"r12","action":"deny","src":[{"link":"u1"}],"dst":[{"internet":true}]},
        {"id":"r13","action":"allow","src":[{"link":"u1","cidr":"10.60.0.0/16"}],"dst":[{"self":true}],"proto":"tcp","ports":["22"]},
        {"id":"r14","action":"allow","src":[{"group":"g2"},{"group":"g3"},{"group":"g9"}],"dst":[{"tailnet":"100.64.0.0/10"},{"cidr":"fd7a:115c:a1e0::/48"}]},
        {"id":"r15","action":"allow","src":[{"internet":true}],"dst":[{"group":"g1"}]},
        {"id":"r16","action":"allow","src":[{"link":"u1"}],"dst":[{"group":"g1","mac":"$PHONE"}],"proto":"tcp","ports":["443"]}
    ]}"""

    val acl = ConfigStore.aclFromJson(JSONObject(shareJson))!!

    val withAcl: HotspotConfig = config.copy(acl = acl)

    /** What [AclConf] makes of it: every rule the phone can enforce, one line per pair and protocol. */
    val aclConf = """
        REV 7.3f2a
        R r1 allow tcp 631,9100 group,g2,192.168.20.0/24 client,g1,192.168.10.0/24,$PRINTER,192.168.10.50
        R r2 allow tcp 8000-8100 group,g2,192.168.20.0/24 client,g1,192.168.10.0/24,$PHONE,-
        R r2 allow udp 8000-8100 group,g2,192.168.20.0/24 client,g1,192.168.10.0/24,$PHONE,-
        R r3 deny tcp 25 group,g1,192.168.10.0/24 internet
        R r4 deny any - group,g2,192.168.20.0/24 tailnet,100.64.0.0/10
        R r5 allow tcp 22 tailnet,100.101.1.7/32 group,g1,192.168.10.0/24
        R r6 allow udp 53 group,g2,192.168.20.0/24 self
        R r7 allow udp 53 group,g2,192.168.20.0/24 addr,8.8.8.8/32
        R r8 deny icmp - client,g1,192.168.10.0/24,$PHONE,- group,g2,192.168.20.0/24
        R r10 allow any - group,g2,192.168.20.0/24 client,g1,192.168.10.0/24,$TV,-
        R r11 allow tcp 80 group,g2,192.168.20.0/24 link,u1,10.48.1.0/24+10.60.0.0/16
        R r12 deny any - link,u1,10.48.1.0/24+10.60.0.0/16 internet
        R r13 allow tcp 22 linknet,u1,10.60.0.0/16 self
        R r16 allow tcp 443 link,u1,10.48.1.0/24+10.60.0.0/16 client,g1,192.168.10.0/24,$PHONE,-
    """.trimIndent() + "\n"

    /** ...and what it leaves out, and why. */
    val skipped = listOf(
        "r9: source and destination are on the same network (g1): devices see each other decides",
        "r14: network Off (g3) is switched off",
        "r14: no network g9 on this phone",
        "r14: fd7a:115c:a1e0::/48: IPv6 isn't filtered on this phone (its networks are IPv4 only)",
        "r14: network g2 has no tailnet access on this phone (its Tailscale access is off)",
        "r15: the internet can't be a source",
    )
}
