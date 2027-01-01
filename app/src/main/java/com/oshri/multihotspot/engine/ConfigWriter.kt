package com.oshri.multihotspot.engine

import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.MacMode
import com.oshri.multihotspot.model.Mac
import com.oshri.multihotspot.model.WifiMode
import java.io.File

/** Renders a validated [HotspotConfig] into the files mh_engine.sh expects. */
object ConfigWriter {

    /** Where the engine copies hostapd's files (must be readable by the hostapd SELinux domain). */
    const val HOSTAPD_DIR = "/data/vendor/wifi/hostapd/mh"

    fun engineConf(c: HotspotConfig, wlHelper: String = ""): String = buildString {
        appendLine("IFACE=${c.iface}")
        appendLine("MAC=${if (c.macMode == MacMode.HARDWARE) "hw" else Mac.normalize(c.bssid) ?: ""}")
        appendLine("WIFI_MODE=${if (c.wifiMode == WifiMode.OFF) "off" else "keep"}")
        appendLine("UPSTREAM=auto")
        appendLine("DEFAULT_GROUP=${defaultGroupId(c)}")
        if (wlHelper.isNotBlank()) appendLine("WL_HELPER=$wlHelper")
        if (c.txPower != 0) appendLine("TXPOWER=${c.txPower}")
    }

    /** Devices without a keyid (should not happen with wpa_psk_file) go to the most restricted group. */
    fun defaultGroupId(c: HotspotConfig): String =
        (c.groups.firstOrNull { !it.internet } ?: c.groups.firstOrNull { !it.devicesSeeEachOther } ?: c.groups.last()).id

    /** [countryCode]: the device's own ([CountryCode]); null = not known, and hostapd leaves the driver's rules as they are. */
    fun hostapdConf(c: HotspotConfig, countryCode: String?): String = buildString {
        appendLine("interface=${c.iface}")
        appendLine("driver=nl80211")
        appendLine("ctrl_interface=/data/vendor/wifi/hostapd/ctrl")
        if (countryCode != null) appendLine("country_code=$countryCode")
        appendLine("hw_mode=g")
        // 0 = automatic: mh_engine.sh picks the channel when it starts (and moves the 40 MHz side with it).
        appendLine("channel=${c.channel}")
        appendLine("ieee80211n=1")
        // 40 MHz: the second 20 MHz channel above (1-7) or below (8-13). hostapd only uses it when no neighbouring
        // network overlaps (802.11n 20/40 coexistence); otherwise it stays at 20 MHz.
        if (c.bandwidth40 && !c.keepWidth24) appendLine("ht_capab=[${if (c.channel <= 7) "HT40+" else "HT40-"}][SHORT-GI-20][SHORT-GI-40]")
        appendLine("wmm_enabled=1")
        // Sleeping clients wake for buffered traffic every DTIM beacon: 1 = every 100 ms (driver default 2 = 200 ms).
        appendLine("beacon_int=100")
        appendLine("dtim_period=1")
        appendLine("max_num_sta=${c.maxClients}")
        appendLine("ap_isolate=${if (c.strictIsolation) 1 else 0}")
        appendLine("ignore_broadcast_ssid=${if (c.hidden) 1 else 0}")
        appendLine("ssid2=${hex(c.ssid)}")
        appendLine("utf8_ssid=1")
        appendLine("wpa=2")
        appendLine("wpa_key_mgmt=WPA-PSK")
        appendLine("rsn_pairwise=CCMP")
        appendLine("wpa_psk_file=$HOSTAPD_DIR/psk.txt")
        if (c.blockedMacs.isNotEmpty()) {
            appendLine("macaddr_acl=0")
            appendLine("deny_mac_file=$HOSTAPD_DIR/deny.txt")
        }
    }

    fun pskFile(c: HotspotConfig): String = buildString {
        c.groups.forEach { appendLine("keyid=${it.id} 00:00:00:00:00:00 ${it.password}") }
    }

    fun groupsConf(c: HotspotConfig): String = buildString {
        c.groups.forEach { g ->
            val dns = listOf(g.dns1, g.dns2).filter { it.isNotBlank() }.joinToString(",")
            appendLine(
                listOf(
                    g.id, g.gateway, g.prefix, g.networkCidr, g.netmask,
                    if (g.internet) 1 else 0, if (g.devicesSeeEachOther) 0 else 1,
                    g.dhcpStart, g.dhcpEnd, "${g.leaseHours}h", dns,
                    if (g.tailscale) 1 else 0,
                    // Group ids only: access to a USB link is the USB part's job (usb.conf REACH_IN), and the
                    // hotspot's firewall resolves REACH in this file.
                    g.canReach.filter { id -> id != g.id && c.groups.any { it.id == id } }.joinToString(",").ifEmpty { "-" },
                ).joinToString(" ")
            )
        }
    }

    /**
     * Groups with their own Tailscale instance: "GROUP EXIT_NODE_IP|- SHARE_SUBNET(0|1) HOSTNAME".
     * An exit node only counts for groups with internet access.
     */
    fun tailscaleConf(c: HotspotConfig): String = buildString {
        c.groups.forEach { g ->
            val exit = g.exitNodeIp.takeIf { g.usesExitNode && g.internet } ?: "-"
            if (exit != "-" || g.shareSubnet) appendLine("${g.id} $exit ${if (g.shareSubnet) 1 else 0} ${g.tailscaleHostname}")
        }
    }

    fun staticConf(c: HotspotConfig): String = buildString {
        c.staticLeases.forEach { l -> Mac.normalize(l.mac)?.let { appendLine("$it ${l.groupId} ${l.ip}") } }
    }

    fun denyFile(c: HotspotConfig): String = buildString {
        c.blockedMacs.mapNotNull { Mac.normalize(it) }.forEach { appendLine(it) }
    }

    /**
     * The USB part's config ("mh_engine.sh usb start <dir>"), or null when no link is switched on. Not part of the
     * hotspot's files (nor its CFGSUM): links apply live, without restarting the hotspot. One record per line, fields
     * space-separated, "-" = empty, lists comma-separated:
     *
     *     APP <appUid>
     *     NETS <every switched-on group's subnet, csv|->
     *     LINK <ID> <phone|rc32> <SERIAL> <GW> <PREFIX> <NETCIDR> <PEER> <INTERNET> <TAILSCALE> <INETSRC> <OTHERAPPS>
     *          <REMOTE csv|-> <REACH_OUT csv|-> <REACH_IN csv|->
     *
     * An rc32 link has no GW/PREFIX/NETCIDR/PEER (its subnet comes from its DHCP lease) and no INTERNET/TAILSCALE; a
     * phone link is never an internet source. REACH_OUT = where the link's side may open connections to, REACH_IN =
     * who may open connections into it; each network as its subnet(s): a group's subnet, a phone link's subnet plus
     * the networks behind its RC32, an rc32 link as "@<id>" (resolved by the engine from the lease) plus the networks
     * behind it. [groups] is chosen by the caller (the applied ones while the hotspot runs: NETS must match the live
     * hotspot); [appUid] is SegAP's uid, the only app (with root) allowed to open the RC32's pages by default.
     */
    fun usbConf(links: List<UsbLink>, groups: List<Group>, appUid: Int): String? {
        val on = links.filter { it.enabled }
        if (on.isEmpty()) return null
        val nets = groups.filter { it.enabled }
        fun f(s: String) = s.filterNot { it.isWhitespace() || it == ',' }.ifEmpty { "-" }
        fun csv(items: List<String>) = items.map { it.filterNot { c -> c.isWhitespace() || c == ',' } }.filter { it.isNotEmpty() }
            .distinct().joinToString(",").ifEmpty { "-" }
        fun remotes(l: UsbLink) = l.remoteSubnets.map { it.trim() }
        /** One network of either kind as the subnets the engine filters on; empty if it isn't switched on. */
        fun expand(id: String): List<String> {
            nets.firstOrNull { it.id == id }?.let { return listOf(it.networkCidr) }
            val l = on.firstOrNull { it.id == id } ?: return emptyList()
            return (if (l.isPhoneRouter) listOf(l.networkCidr) else listOf("@${l.id}")) + remotes(l)
        }
        return buildString {
            appendLine("APP $appUid")
            appendLine("NETS ${csv(nets.map { it.networkCidr })}")
            on.forEach { l ->
                val phone = l.isPhoneRouter
                val reachOut = l.canReach.filter { it != l.id }.flatMap { expand(it) }
                val reachIn = (nets.filter { l.id in it.canReach }.map { it.id } +
                    on.filter { it.id != l.id && l.id in it.canReach }.map { it.id }).flatMap { expand(it) }
                appendLine(
                    listOf(
                        "LINK", f(l.id), if (phone) "phone" else "rc32", f(l.serial),
                        if (phone) f(l.gateway) else "-", if (phone) l.prefix.toString() else "-",
                        if (phone) f(l.networkCidr) else "-", if (phone) f(l.peerIp) else "-",
                        if (phone && l.internet) 1 else 0, if (phone && l.tailscale) 1 else 0,
                        if (!phone && l.internetSource) 1 else 0, if (l.otherAppsMayReach) 1 else 0,
                        csv(remotes(l)), csv(reachOut), csv(reachIn),
                    ).joinToString(" ")
                )
            }
        }
    }

    /** Writes [text] as [dir]/usb.conf; null (no link switched on) deletes an old one. */
    fun writeUsb(text: String?, dir: File) {
        val f = File(dir, "usb.conf")
        if (text == null) {
            f.delete()
            return
        }
        dir.mkdirs()
        val tmp = File(dir, "usb.conf.tmp")
        tmp.writeText(text)
        if (!tmp.renameTo(f)) {
            f.delete()
            tmp.renameTo(f)
        }
    }

    /**
     * The access policy share as the engine's acl.conf ([AclConf], where the format is described), or null when the
     * config has none. [c]: resolved against its networks, links and fixed IPs ([AclConf.target]).
     */
    fun aclConf(c: HotspotConfig): String? = AclConf.compile(c).text

    /** Writes [text] as [dir]/acl.conf; null (no share) deletes an old one. */
    fun writeAcl(text: String?, dir: File) {
        val f = File(dir, "acl.conf")
        if (text == null) {
            f.delete()
            return
        }
        dir.mkdirs()
        val tmp = File(dir, "acl.conf.tmp")
        tmp.writeText(text)
        if (!tmp.renameTo(f)) {
            f.delete()
            tmp.renameTo(f)
        }
    }

    /** Writes all engine files into [dir] (replacing its previous content). */
    fun writeAll(c: HotspotConfig, countryCode: String?, dir: File, wlHelper: String = "") {
        dir.deleteRecursively()
        dir.mkdirs()
        File(dir, "engine.conf").writeText(engineConf(c, wlHelper))
        File(dir, "hostapd.conf").writeText(hostapdConf(c, countryCode))
        File(dir, "psk.txt").writeText(pskFile(c))
        File(dir, "groups.conf").writeText(groupsConf(c))
        File(dir, "static.conf").writeText(staticConf(c))
        if (c.blockedMacs.isNotEmpty()) File(dir, "deny.txt").writeText(denyFile(c))
        tailscaleConf(c).takeIf { it.isNotEmpty() }?.let { File(dir, "ts.conf").writeText(it) }
        // The access policy goes in at every start (after the firewall), and live with "mh_engine.sh acl".
        aclConf(c)?.let { File(dir, "acl.conf").writeText(it) }
    }

    private fun hex(s: String): String = s.toByteArray(Charsets.UTF_8).joinToString("") { "%02x".format(it.toInt() and 0xFF) }
}
