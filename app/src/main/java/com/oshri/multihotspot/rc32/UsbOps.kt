package com.oshri.multihotspot.rc32

import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.model.Validation
import com.oshri.multihotspot.model.active
import org.json.JSONObject

/**
 * The decisions behind HotspotController's USB link operations, as plain functions of the config and the engine's
 * status (so they can be tested without Android): what the engine's USB part runs, what the RC32 is told over its
 * console, and how links and networks are removed.
 */
object UsbOps {

    /**
     * The usb.conf the engine's USB part should run now (null: no link is switched on).
     *
     * Links always come from the saved config: they apply live, never with Apply. The Wi-Fi networks' subnets (NETS,
     * and each network a link may reach or be reached from) must match what the hotspot really runs, so while it runs
     * ([running]) they come from [applied], the config it was started with: editing a network's gateway changes
     * nothing here until Apply. Which networks may reach a link is taken from the saved networks though: that access
     * is a USB link setting (the link editor saves it, and it never asks for Apply), so it applies at once.
     */
    fun usbConfFor(config: HotspotConfig, applied: HotspotConfig?, running: Boolean, appUid: Int): String? {
        val links = config.active().usbLinks
        val groups = if (running) {
            (applied ?: config).active().groups.map { g -> g.copy(canReach = config.group(g.id)?.canReach ?: g.canReach) }
        } else {
            config.active().groups
        }
        return ConfigWriter.usbConf(links, groups, appUid)
    }

    /**
     * The hotspot's internet source as the user knows it: the engine names a routing table, and the tables of RC32s
     * that are an internet source (610xx) mean nothing to the user. Anything else is shown as it is. [linux]: the board
     * with this serial runs SegAP itself.
     */
    fun upstreamName(upstream: String, usb: UsbStatus?, config: HotspotConfig, linux: (String) -> Boolean = { false }): String {
        if (!upstream.matches(Regex("^610\\d\\d$"))) return upstream
        val id = usb?.links?.firstOrNull { it.table == upstream }?.id
        val name = id?.let { config.networkName(it) }
        if (name != null && config.usbLink(id)?.let { linux(it.serial) } == true) return "SegAP board $name"
        return if (name != null) "RC32 $name" else "RC32"
    }

    /** [c] without link [id], and without access to it from any network or link. */
    fun withoutLink(c: HotspotConfig, id: String): HotspotConfig = c.copy(
        usbLinks = c.usbLinks.filter { it.id != id }.map { it.copy(canReach = it.canReach - id) },
        groups = c.groups.map { it.copy(canReach = it.canReach - id) },
    )

    /** [c] without Wi-Fi network [id]: its fixed IPs go, and so does access to it from other networks and links. */
    fun withoutGroup(c: HotspotConfig, id: String): HotspotConfig = c.copy(
        groups = c.groups.filter { it.id != id }.map { it.copy(canReach = it.canReach - id) },
        staticLeases = c.staticLeases.filter { it.groupId != id },
        usbLinks = c.usbLinks.map { it.copy(canReach = it.canReach - id) },
    )

    /**
     * Problems [Validation.usbLinks] finds in [c] that concern [link]: its own, and pair problems reported on the
     * other link that name it. Problems of other links (say a group edit made one overlap) don't block this one.
     */
    fun linkErrors(c: HotspotConfig, link: UsbLink): List<String> {
        val label = link.name.ifBlank { link.id }
        return Validation.usbLinks(c).filter { it.startsWith("$label: ") || it.contains(label) || !it.contains(": ") }
    }

    /** Whether saving [new] over [old] changes what SegAP writes into the RC32 in uplink mode (it then restarts). */
    fun addressingChanged(old: UsbLink?, new: UsbLink): Boolean =
        old == null || old.gateway != new.gateway || old.prefix != new.prefix || old.peerIp != new.peerIp ||
            old.dns1 != new.dns1 || old.dns2 != new.dns2

    /**
     * After [old] was replaced by [new] in one save (the management server's config.put): the links whose RC32 must
     * be told their new addressing, as HotspotController.saveUsbLink does for one link. Phone-is-the-router links,
     * switched on, that were phone-is-the-router before, whose addressing changed and whose board is plugged in
     * ([plugged], by serial). And new links whose board must be told its role ([needsRole]: LinuxBoard.needsRole; an RC32
     * keeps the one it has).
     */
    fun linksToSetUp(old: HotspotConfig, new: HotspotConfig, needsRole: (UsbLink) -> Boolean = { false }, plugged: (String) -> Boolean): List<String> =
        new.usbLinks.filter { l ->
            val o = old.usbLink(l.id)
            l.enabled && plugged(l.serial) &&
                (if (o == null) needsRole(l) else l.isPhoneRouter && o.isPhoneRouter && addressingChanged(o, l))
        }.map { it.id }

    /**
     * Whether saving [new] over [old] changes what only root carries out (USB links are root only: the app's link
     * controls need it): a link added, deleted or changed (its name and the order aside), or a network's access to a
     * link. Access that goes with a deleted network or link ([withoutGroup], [withoutLink]) doesn't count by itself.
     */
    fun linkChangesNeedRoot(old: HotspotConfig, new: HotspotConfig): Boolean {
        val ids = (new.groups.map { it.id } + new.usbLinks.map { it.id }).toSet()
        val linkIds = new.usbLinks.map { it.id }.toSet()
        fun links(c: HotspotConfig) = c.usbLinks.associate { l ->
            l.id to l.copy(name = "", canReach = l.canReach.filter { it in ids }.distinct().sorted())
        }
        fun access(c: HotspotConfig) = new.groups.associate { g ->
            g.id to c.group(g.id)?.canReach.orEmpty().filter { it in linkIds }.toSet()
        }
        return links(old) != links(new) || access(old) != access(new)
    }

    /**
     * The console command that puts the RC32 into [mode] for [link]. PHONE_ROUTER: the USB uplink ("wan") with the
     * link's static address for the board (the phone runs no DHCP server for links), always given explicitly so
     * no older uplink setting of the board is used. [sendWanAdmin]: also allow admin from the phone over the uplink
     * (only when the board's config doesn't have the setting yet: the user's own choice is kept). RC32_ROUTER: its
     * USB LAN ("lan"), where the phone gets an address by DHCP. [halowNat]: also set NAT on its HaLow LAN (a managed
     * HaLow network: off in uplink mode, back on when the RC32 becomes the router); null leaves it.
     */
    fun modeCommand(link: UsbLink, mode: UsbLinkMode, sendWanAdmin: Boolean, halowNat: Boolean? = null): String {
        val o = if (mode == UsbLinkMode.PHONE_ROUTER) {
            JSONObject()
                .put("usb", JSONObject().put("mode", "wan").apply { if (sendWanAdmin) put("wan_admin", true) })
                .put("wan", JSONObject().put("ifs", JSONObject().put("usb", JSONObject()
                    .put("dhcp", false).put("ip", link.peerIp).put("mask", link.netmask).put("gw", link.gateway)
                    .put("dns1", link.dns1).put("dns2", link.dns2))))
        } else {
            JSONObject().put("usb", JSONObject().put("mode", "lan"))
        }
        halowNat?.let { o.put("halow", JSONObject().put("lan", JSONObject().put("nat", it))) }
        return "config set $o"
    }

    /** The console command that turns NAT on the RC32's HaLow LAN on or off. */
    fun halowNatCommand(on: Boolean): String =
        "config set ${JSONObject().put("halow", JSONObject().put("lan", JSONObject().put("nat", on)))}"

    /**
     * What turning a managed HaLow network on or off ([on]) for [link] takes, from the RC32's own config ([board]:
     * its console's "config"). [problems] stop it; [warnings] are for the user to accept; [halowLan] is the HaLow
     * LAN's subnet (listed behind the RC32 when it is turned on); [command] is what the RC32 is told.
     */
    data class ManagedHalowPlan(val problems: List<String>, val warnings: List<String>, val halowLan: String?, val command: String)

    fun managedHalowPlan(link: UsbLink, board: JSONObject, on: Boolean): ManagedHalowPlan {
        if (!on) return ManagedHalowPlan(emptyList(), emptyList(), null, halowNatCommand(true))
        val problems = mutableListOf<String>()
        val warnings = mutableListOf<String>()
        if (!link.isPhoneRouter) problems += "Only for a \"Phone is the router\" link: when the RC32 is the router, its HaLow network needs its NAT"
        if (!link.internet && !link.tailscale) {
            problems += "Turn on Internet access or Reach your tailnet first: without NAT on the RC32, its HaLow network's devices go out through the phone"
        }
        val h = board.optJSONObject("halow")
        when (val mode = h?.optString("mode", "off") ?: "off") {
            "ap" -> {}
            "mesh_gw" -> problems += "The RC32 is a HaLow mesh gateway: its mesh needs NAT on its HaLow network"
            "off" -> problems += "The RC32's HaLow is off: it has no HaLow network"
            else -> problems += "The RC32 is a HaLow ${if (mode == "sta") "station" else "mesh point"}, not the access point: it has no HaLow network of its own"
        }
        val lan = h?.optJSONObject("lan")
        val ip = lan?.optString("ip", "")?.let { Ipv4.parse(it) }
        val prefix = lan?.optString("mask", "")?.let { maskPrefix(it) }
        val cidr = if (ip != null && prefix != null && prefix in 16..30) "${Ipv4.format(Ipv4.network(ip, prefix))}/$prefix" else null
        if (cidr == null && problems.isEmpty()) problems += "The RC32's HaLow network has no usable address (halow.lan)"
        // Its other uplinks: traffic that fails over to one of them leaves the RC32 without NAT.
        val others = buildList {
            if (board.optJSONObject("eth")?.optString("mode") == "wan") add("Ethernet")
            if (board.optJSONObject("wifi")?.optString("mode") in setOf("sta", "apsta")) add("Wi-Fi client")
        }
        if (others.isNotEmpty()) {
            warnings += "The RC32 has another uplink besides USB in its uplink order, wan.order (${others.joinToString(", ")}). When it switches to it, its HaLow " +
                "devices' traffic leaves without NAT and loses the internet. Make USB its only uplink, or keep NAT on."
        }
        return ManagedHalowPlan(problems, warnings, cidr, halowNatCommand(false))
    }

    /** Moves the RC32's USB LAN to 192.168.[k].0/24 (router .1, DHCP .100-.199, as the board's own default). */
    fun moveSubnetCommand(k: Int): String = "config set ${JSONObject().put("usb", lanSubnet(k))}"

    /** The board's "usb" settings for the USB LAN 192.168.[k].0/24. */
    internal fun lanSubnet(k: Int): JSONObject = JSONObject().put("lan", JSONObject().put("ip", "192.168.$k.1").put("mask", "255.255.255.0")
        .put("dhcp_start", "192.168.$k.100").put("dhcp_end", "192.168.$k.199"))

    /** Sets the RC32's admin password (JSON-escaped: any printable character is allowed). */
    fun passwordCommand(pass: String): String =
        "config set ${JSONObject().put("sys", JSONObject().put("admin_pass", pass))}"

    /** HaLowRouter's rule for its admin password: 4-63 printable ASCII characters. null = fine. */
    fun adminPassProblem(pass: String): String? = when {
        pass.length < 4 -> "At least 4 characters"
        pass.length > 63 -> "At most 63 characters"
        pass.any { it.code < 32 || it.code > 126 } -> "Use plain ASCII characters only"
        else -> null
    }

    /**
     * A free 192.168.K.0/24 for an RC32's USB LAN, K in 170..249 like the board's own choice (but never 178, which
     * HaLowRouter skips too): one that overlaps no Wi-Fi network, link subnet or network behind an RC32 in [c], no
     * address the engine reports on a link now ([usb]), and none of the phone's networks ([live], from its
     * interfaces). [current]: the link's subnet now (the reason to move): avoided as well. null if none is free.
     */
    fun freeRc32Octet(c: HotspotConfig, usb: UsbStatus?, live: List<Pair<Long, Int>>, current: Pair<Long, Int>? = null): Int? {
        val taken = buildList {
            c.groups.forEach { g -> Ipv4.parse(g.gateway)?.let { add(it to g.prefix.coerceIn(0, 32)) } }
            c.usbLinks.forEach { l ->
                Ipv4.parse(l.gateway)?.let { add(it to l.prefix.coerceIn(0, 32)) }
                l.remoteSubnets.mapNotNull { Ipv4.parseCidr(it) }.forEach { add(it) }
            }
            usb?.links?.forEach { s -> Ipv4.parse(s.ip ?: "")?.let { add(it to (s.prefix ?: 24).coerceIn(0, 32)) } }
            addAll(live)
            current?.let { add(it) }
        }
        return (170..249).filter { it != 178 }.firstOrNull { k ->
            val net = Ipv4.parse("192.168.$k.0")!!
            taken.none { (a, p) -> Ipv4.overlaps(net, 24, a, p) }
        }
    }
}
