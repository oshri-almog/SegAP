package com.oshri.multihotspot.model

import com.oshri.multihotspot.engine.EngineMode

/**
 * One password on the shared SSID. Devices that join with [password] land in this group's LAN.
 * [id] is the hostapd keyid and engine tag: lowercase [a-z0-9]+, fixed once created.
 */
data class Group(
    val id: String,
    val name: String,
    val password: String,
    val gateway: String,
    val prefix: Int,
    val dhcpStart: String,
    val dhcpEnd: String,
    val leaseHours: Int = 12,
    val internet: Boolean = true,
    val devicesSeeEachOther: Boolean = true,
    val dns1: String = "1.1.1.1",
    val dns2: String = "8.8.8.8",
    /** Devices in this group can reach the Tailscale network the phone is signed in to. */
    val tailscale: Boolean = false,
    /** Ids of other groups whose devices this group may open connections to (one-way; replies are allowed). */
    val canReach: List<String> = emptyList(),
    /**
     * Tailscale exit node (its 100.x address) this group's internet goes out through, via a Tailscale instance
     * SegAP runs for this group alone. Empty = normal internet. While the node is unreachable the group uses
     * the normal internet connection.
     */
    val exitNodeIp: String = "",
    /** How Tailscale names [exitNodeIp], for display only. */
    val exitNodeName: String = "",
    /**
     * Share this group with the tailnet: its Tailscale instance advertises the group's subnet as a subnet route,
     * so tailnet devices reach this group's devices (once the route is approved in the tailnet).
     */
    val shareSubnet: Boolean = false,
    /** Switched off: its password doesn't work and it isn't set up at all (kept for switching back on). */
    val enabled: Boolean = true,
) {
    val usesExitNode: Boolean get() = exitNodeIp.isNotBlank()

    /** SegAP runs a Tailscale instance for this group (exit node and/or shared subnet). */
    val hasTailscaleInstance: Boolean get() = usesExitNode || shareSubnet

    /** Device name of this group's Tailscale instance in the tailnet: "segap-" + the network's name. */
    val tailscaleHostname: String
        get() {
            // Trim after truncating: a DNS label can't end with '-'.
            val slug = name.lowercase().map { if (it in 'a'..'z' || it in '0'..'9') it else '-' }.joinToString("")
                .replace(Regex("-+"), "-").trim('-').take(50).trim('-')
            return "segap-" + slug.ifEmpty { id }
        }

    val networkCidr: String
        get() {
            val gw = Ipv4.parse(gateway) ?: return ""
            return "${Ipv4.format(Ipv4.network(gw, prefix))}/$prefix"
        }

    val netmask: String get() = Ipv4.format(Ipv4.mask(prefix))
}

/** A fixed address for one device inside one group. */
data class StaticLease(
    val mac: String,
    val groupId: String,
    val ip: String,
    val label: String = "",
)

/**
 * Which side of a [UsbLink] is the router. PHONE_ROUTER: the phone owns the link's subnet and is the RC32's uplink
 * (the RC32 runs USB mode "wan" with a static address SegAP writes over its console). RC32_ROUTER: the RC32 runs its
 * USB LAN (mode "lan") and the phone is a DHCP client on it.
 */
enum class UsbLinkMode { PHONE_ROUTER, RC32_ROUTER }

/**
 * An RC32 (HaLowRouter) board on the phone's USB port. Kept apart from [Group] (which stays Wi-Fi only: password,
 * hostapd keyid, DHCP) but in the same id namespace, so [Group.canReach] and [canReach] can name either kind.
 * Root only; the hotspot never restarts for a change here (see [normalized]).
 */
data class UsbLink(
    /** "u1", "u2"...: ^[a-z0-9]{1,16}$, unique across groups and links. */
    val id: String,
    val name: String,
    /** The RC32's factory STA MAC as 12 uppercase hex = its USB iSerial; the same in every USB mode. */
    val serial: String,
    val mode: UsbLinkMode = UsbLinkMode.RC32_ROUTER,
    val enabled: Boolean = true,
    /**
     * PHONE_ROUTER addressing: the phone's address on the link. Kept (pre-filled) in RC32_ROUTER mode too, so a
     * switch of direction needs no addressing step.
     */
    val gateway: String = "",
    val prefix: Int = 24,
    /** PHONE_ROUTER: the RC32's static uplink address (written into the RC32; the phone runs no DHCP server). */
    val peerIp: String = "",
    /** PHONE_ROUTER: DNS servers written into the RC32's static uplink settings. */
    val dns1: String = "1.1.1.1",
    val dns2: String = "8.8.8.8",
    /** PHONE_ROUTER: forward and NAT the RC32 side to the phone's internet. */
    val internet: Boolean = true,
    /** PHONE_ROUTER: the RC32 side can reach the Tailscale app's tailnet (100.64.0.0/10) through the phone. */
    val tailscale: Boolean = false,
    /** Ids of groups and links this link's side may open connections to (one-way; replies are allowed). */
    val canReach: List<String> = emptyList(),
    /** Subnets behind the RC32 (its HaLow or Wi-Fi LAN...), routed via its address on the link. */
    val remoteSubnets: List<String> = emptyList(),
    /** RC32_ROUTER: the hotspot uses the RC32's internet while it works (internet only, never its private networks). */
    val internetSource: Boolean = false,
    /** Other apps on the phone may open connections to the RC32 side (off: only SegAP, e.g. the RC32's web page). */
    val otherAppsMayReach: Boolean = false,
    /**
     * PHONE_ROUTER: a managed HaLow network. SegAP turned NAT off on the RC32's HaLow LAN (halow.lan.nat=false, over
     * its console) and routes that LAN behind the RC32, so the management server reaches the units on it through the
     * phone (their answers come back unchanged); its devices reach the internet through the phone's NAT, so the
     * link needs [internet] or [tailscale]. Changed only in the app (it sets the RC32 first).
     */
    val managedHalow: Boolean = false,
) {
    val isPhoneRouter: Boolean get() = mode == UsbLinkMode.PHONE_ROUTER

    /** The PHONE_ROUTER subnet from [gateway]/[prefix] ("" if the gateway isn't valid). */
    val networkCidr: String
        get() {
            val gw = Ipv4.parse(gateway) ?: return ""
            if (prefix !in 0..32) return ""
            return "${Ipv4.format(Ipv4.network(gw, prefix))}/$prefix"
        }

    val netmask: String get() = Ipv4.format(Ipv4.mask(prefix.coerceIn(0, 32)))

    companion object {
        /**
         * Third octets of the 192.168.x.0/24 subnets HaLowRouter uses for its own networks by default: Ethernet LAN
         * 110, Wi-Fi AP 4, HaLow 150, and the USB LAN each board picks from its MAC in 170..249. SegAP's own subnets
         * stay out of them, or an RC32 on its defaults would clash.
         */
        val RC32_LAN_OCTETS: Set<Int> = setOf(4, 110, 150) + (170..249)

        /** Normalizes a USB serial (also the "AA:BB:..." form a board with USB networking off reports) to 12 uppercase hex. */
        fun normalizeSerial(text: String): String? {
            val s = text.trim().uppercase().replace(":", "").replace("-", "")
            return s.takeIf { it.matches(Regex("^[0-9A-F]{12}$")) }
        }
    }
}

enum class WifiMode { KEEP, OFF }

/** The access point's MAC (BSSID): a random one SegAP keeps (HotspotConfig.bssid), or the phone's own. */
enum class MacMode { RANDOM, HARDWARE }

data class HotspotConfig(
    val ssid: String,
    val channel: Int,
    val hidden: Boolean = false,
    val maxClients: Int = 10,
    val bssid: String,
    /** The Wi-Fi adapter the hotspot runs on ([RadioIface]). */
    val iface: String = RadioIface.BUILT_IN,
    val wifiMode: WifiMode = WifiMode.KEEP,
    /** When false, devices may talk to each other directly over Wi-Fi (needed for casting/discovery), weaker isolation. */
    val strictIsolation: Boolean = true,
    val groups: List<Group>,
    val staticLeases: List<StaticLease> = emptyList(),
    val blockedMacs: List<String> = emptyList(),
    /** 5 GHz instead of 2.4 GHz (Shizuku engine only: the phone's own hotspot). */
    val band5: Boolean = false,
    /** 5 GHz channel, 0 = let the phone choose. */
    val channel5: Int = 0,
    /** Transmit power limit in dBm; 0 = no limit (the legal maximum). Root engine; applies to the whole radio. */
    val txPower: Int = 0,
    /** 40 MHz channel width on 2.4 GHz (only where no neighbouring network overlaps; else 20 MHz). Root engine. */
    val bandwidth40: Boolean = false,
    /** The 2.4 GHz width as the radio is set ([bandwidth40] is then not used): on a phone, its usual 20 MHz. */
    val keepWidth24: Boolean = false,
    val macMode: MacMode = MacMode.RANDOM,
    /** Which engine runs this profile (Automatic / Root only / Shizuku only); null only in configs from before 1.3. */
    val engineMode: EngineMode? = null,
    /**
     * Saved sets of hotspot settings (name, channel, radio...); the fields above are always the [activeProfile]'s
     * (see [syncedProfiles]). Empty only in configs from before profiles.
     */
    val profiles: List<HotspotProfile> = emptyList(),
    val activeProfile: String = "",
    /** RC32 boards on USB (root only). Shared by all profiles, like the networks; never part of the hotspot's own run. */
    val usbLinks: List<UsbLink> = emptyList(),
    /**
     * This phone's share of the management server's access policy (null: none). Applied live by the root engine,
     * never with Apply (see [normalized]).
     */
    val acl: Acl? = null,
    /**
     * The block of subnets the management server gave this phone (null: none). New networks take theirs from it
     * ([suggestNewGroup]); the server renumbers the existing ones. Never a reason for Apply.
     */
    val addressing: Addressing? = null,
) {
    fun group(id: String): Group? = groups.firstOrNull { it.id == id }

    fun usbLink(id: String): UsbLink? = usbLinks.firstOrNull { it.id == id }

    /** Name of the group or USB link [id] (canReach lists either); null if neither exists. */
    fun networkName(id: String): String? = group(id)?.name ?: usbLink(id)?.name

    private fun idTaken(id: String) = groups.any { it.id == id } || usbLinks.any { it.id == id }

    fun nextGroupId(): String {
        var n = groups.size + 1
        while (idTaken("g$n")) n++
        return "g$n"
    }

    fun nextUsbLinkId(): String {
        var n = usbLinks.size + 1
        while (idTaken("u$n")) n++
        return "u$n"
    }

    companion object {
        val CHANNELS_24GHZ = (1..13).toList()
        /** Non-DFS 5 GHz channels (DFS channels make the hotspot wait for radar checks or move). */
        val CHANNELS_5GHZ = listOf(36, 40, 44, 48, 149, 153, 157, 161, 165)
        /** Transmit power limits offered (dBm); 0 = no limit. */
        val TX_POWERS = listOf(17, 14, 11, 8, 5)

        fun default(): HotspotConfig = HotspotConfig(
            ssid = "S10-Hotspot",
            channel = 6,
            bssid = Mac.randomLocal(),
            groups = listOf(
                Group(
                    id = "g1", name = "Home", password = Passwords.generate(),
                    gateway = "192.168.10.1", prefix = 24,
                    dhcpStart = "192.168.10.100", dhcpEnd = "192.168.10.200",
                    internet = true, devicesSeeEachOther = true,
                ),
                Group(
                    id = "g2", name = "Guest", password = Passwords.generate(),
                    gateway = "192.168.20.1", prefix = 24,
                    dhcpStart = "192.168.20.100", dhcpEnd = "192.168.20.200",
                    leaseHours = 2, internet = true, devicesSeeEachOther = false,
                ),
            ),
        )
    }
}

/** The hotspot settings a profile holds; the networks are shared by all profiles. */
data class HotspotProfile(
    val id: String,
    val name: String,
    val ssid: String,
    val channel: Int,
    val hidden: Boolean = false,
    val maxClients: Int = 10,
    val bssid: String,
    /** The Wi-Fi adapter the hotspot runs on ([RadioIface]). */
    val iface: String = RadioIface.BUILT_IN,
    val wifiMode: WifiMode = WifiMode.KEEP,
    val strictIsolation: Boolean = true,
    val band5: Boolean = false,
    val channel5: Int = 0,
    /** Transmit power limit in dBm; 0 = no limit (the legal maximum). Root engine; applies to the whole radio. */
    val txPower: Int = 0,
    /** 40 MHz channel width on 2.4 GHz (only where no neighbouring network overlaps; else 20 MHz). Root engine. */
    val bandwidth40: Boolean = false,
    /** The 2.4 GHz width as the radio is set ([bandwidth40] is then not used): on a phone, its usual 20 MHz. */
    val keepWidth24: Boolean = false,
    val macMode: MacMode = MacMode.RANDOM,
    /** Which engine runs this profile (Automatic / Root only / Shizuku only); null only in configs from before 1.3. */
    val engineMode: EngineMode? = null,
)

/** The current hotspot settings as profile [id] / [name]. */
fun HotspotConfig.asProfile(id: String, name: String) = HotspotProfile(
    id = id, name = name, ssid = ssid, channel = channel, hidden = hidden, maxClients = maxClients, bssid = bssid,
    iface = iface, wifiMode = wifiMode, strictIsolation = strictIsolation, band5 = band5, channel5 = channel5,
    txPower = txPower, bandwidth40 = bandwidth40, keepWidth24 = keepWidth24, macMode = macMode, engineMode = engineMode,
)

/** The config with [p]'s hotspot settings in effect. */
fun HotspotConfig.withSettingsOf(p: HotspotProfile) = copy(
    ssid = p.ssid, channel = p.channel, hidden = p.hidden, maxClients = p.maxClients, bssid = p.bssid, iface = p.iface,
    wifiMode = p.wifiMode, strictIsolation = p.strictIsolation, band5 = p.band5, channel5 = p.channel5,
    txPower = p.txPower, bandwidth40 = p.bandwidth40, keepWidth24 = p.keepWidth24, macMode = p.macMode, engineMode = p.engineMode,
    activeProfile = p.id,
)

/**
 * The config with its profile list consistent: at least one profile (a config from before profiles gets "Default"),
 * a valid [HotspotConfig.activeProfile], and that profile holding the current hotspot settings.
 */
fun HotspotConfig.syncedProfiles(): HotspotConfig {
    if (profiles.isEmpty()) return copy(profiles = listOf(asProfile("p1", "Default")), activeProfile = "p1")
    val active = profiles.firstOrNull { it.id == activeProfile } ?: profiles.first()
    return copy(profiles = profiles.map { if (it.id == active.id) asProfile(it.id, it.name) else it }, activeProfile = active.id)
}

/** The network the Shizuku engine (the phone's own hotspot: one password) runs: the first one switched on. */
fun HotspotConfig.shizukuNetwork(): Group? = groups.firstOrNull { it.enabled }

fun HotspotConfig.nextProfileId(): String {
    var n = profiles.size + 1
    while (profiles.any { it.id == "p$n" }) n++
    return "p$n"
}

/**
 * What the engine runs: only the networks that are switched on, and only what refers to them (fixed IPs, access
 * between networks). Profiles are app-side only.
 */
fun HotspotConfig.active(): HotspotConfig {
    val on = groups.filter { it.enabled }
    val links = usbLinks.filter { it.enabled }
    val groupIds = on.map { it.id }.toSet()
    // Access may point at a network of either kind; only switched-on ones are set up.
    val ids = groupIds + links.map { it.id }
    return copy(
        groups = on.map { g -> g.copy(canReach = g.canReach.filter { it in ids }) },
        usbLinks = links.map { l -> l.copy(canReach = l.canReach.filter { it in ids }) },
        staticLeases = staticLeases.filter { it.groupId in groupIds },
        profiles = emptyList(), activeProfile = "",
    )
}

/**
 * Order-insensitive form of what the engine runs, so re-saving the same settings (or editing a network that is
 * switched off, or a profile's name) doesn't look like a change. 5 GHz is Shizuku-only.
 * USB links aren't part of the hotspot's run (the engine's USB part applies them live, without a restart), so they
 * and the link ids in a group's access list never ask for Apply; nor does the access policy ([HotspotConfig.acl]).
 */
fun HotspotConfig.normalized(): HotspotConfig {
    val a = active()
    val groupIds = a.groups.map { it.id }.toSet()
    return a.copy(
        groups = a.groups.map { g -> g.copy(canReach = g.canReach.filter { it in groupIds }) },
        usbLinks = emptyList(),
        staticLeases = staticLeases.filter { l -> groups.any { it.id == l.groupId && it.enabled } }
            .sortedWith(compareBy({ it.groupId }, { it.mac })),
        blockedMacs = blockedMacs.map { it.lowercase() }.sorted(),
        band5 = false, channel5 = 0, engineMode = null,
        // The access policy applies live (mh_engine.sh "acl"): never a reason for Apply. Nor is the address plan.
        acl = null, addressing = null,
    )
}

/**
 * The part of the config the Shizuku engine uses: Wi-Fi name, the first switched-on network's password and
 * isolation, radio settings, block list. Changes elsewhere (USB links included: root only) don't need Apply there.
 */
fun HotspotConfig.shizukuView(): HotspotConfig = active().copy(
    groups = active().groups.take(1).map { g ->
        Group(id = g.id, name = "", password = g.password, gateway = "", prefix = 0, dhcpStart = "", dhcpEnd = "",
            devicesSeeEachOther = g.devicesSeeEachOther)
    },
    usbLinks = emptyList(),
    staticLeases = emptyList(), bssid = "", iface = "", wifiMode = WifiMode.KEEP, strictIsolation = true,
    txPower = 0, bandwidth40 = false, keepWidth24 = false, macMode = MacMode.RANDOM, engineMode = null,
    channel = if (band5) 0 else channel, channel5 = if (band5) channel5 else 0,
    blockedMacs = blockedMacs.map { it.lowercase() }.sorted(),
    acl = null, addressing = null,
)

/**
 * Subnets USB links use (address, prefix): every link's own subnet (also the pre-filled one of an RC32_ROUTER
 * link, so switching it later doesn't clash) and the networks behind each RC32.
 */
private fun HotspotConfig.usbSubnets(): List<Pair<Long, Int>> = usbLinks.flatMap { l ->
    listOfNotNull(Ipv4.parse(l.gateway)?.takeIf { l.prefix in 0..32 }?.let { it to l.prefix }) +
        l.remoteSubnets.mapNotNull { Ipv4.parseCidr(it) }
}

/**
 * The subnet a new network takes on a phone the management server manages the addresses of ([HotspotConfig.addressing]):
 * the lowest subnet of its block that no network of the phone (switched on or not, USB links and the networks behind
 * the boards included) overlaps. null: no managed block, or it is full.
 */
fun HotspotConfig.freeManagedSubnet(): Pair<Long, Int>? {
    val a = addressing?.takeIf { it.managed } ?: return null
    val taken = groups.mapNotNull { g -> Ipv4.parse(g.gateway)?.takeIf { g.prefix in 0..32 }?.let { it to g.prefix } } + usbSubnets()
    return a.subnets().firstOrNull { (net, p) -> taken.none { (t, tp) -> Ipv4.overlaps(net, p, t, tp) } }
}

/**
 * Suggests a subnet for a new group: the lowest free one of the management server's block ([freeManagedSubnet]:
 * gateway .1, DHCP .100-.200), else the next free 192.168.N.0/24. That one skips the subnets RC32 boards use by
 * default ([UsbLink.RC32_LAN_OCTETS]): an RC32 on USB, or one the phone reaches, would clash with the group.
 */
fun HotspotConfig.suggestNewGroup(name: String): Group {
    freeManagedSubnet()?.let { (net, p) ->
        return Group(
            id = nextGroupId(), name = name, password = Passwords.generate(),
            gateway = Ipv4.format(net + 1), prefix = p,
            dhcpStart = Ipv4.format(net + 100), dhcpEnd = Ipv4.format(net + 200),
        )
    }
    val used = groups.mapNotNull { Ipv4.parse(it.gateway) }.map { (it shr 8) and 255 }.toSet()
    val links = usbSubnets()
    fun free(third: Int) = third.toLong() !in used && third !in UsbLink.RC32_LAN_OCTETS &&
        links.none { (a, p) -> Ipv4.overlaps(Ipv4.parse("192.168.$third.0")!!, 24, a, p) }
    val third = (10..250 step 10).firstOrNull { free(it) } ?: (1..254).firstOrNull { free(it) } ?: 1
    return Group(
        id = nextGroupId(), name = name, password = Passwords.generate(),
        gateway = "192.168.$third.1", prefix = 24,
        dhcpStart = "192.168.$third.100", dhcpEnd = "192.168.$third.200",
    )
}

/**
 * A new link for the RC32 with [serial]. Every field is filled in (also the PHONE_ROUTER addressing when [mode] is
 * RC32_ROUTER, the default), so switching the direction later needs no addressing step: the first 10.48.K.0/24
 * that overlaps no group, link or network behind an RC32; the phone is .1, the RC32 .2.
 */
fun HotspotConfig.suggestUsbLink(serial: String, name: String, mode: UsbLinkMode = UsbLinkMode.RC32_ROUTER): UsbLink {
    val taken = groups.mapNotNull { g -> Ipv4.parse(g.gateway)?.let { it to g.prefix } } + usbSubnets()
    val k = (1..254).firstOrNull { k -> taken.none { (a, p) -> Ipv4.overlaps(Ipv4.parse("10.48.$k.0")!!, 24, a, p) } } ?: 1
    return UsbLink(
        id = nextUsbLinkId(), name = name, serial = UsbLink.normalizeSerial(serial) ?: serial.trim().uppercase(),
        mode = mode, gateway = "10.48.$k.1", prefix = 24, peerIp = "10.48.$k.2",
    )
}

object Passwords {
    private const val ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"

    fun generate(length: Int = 12): String {
        val r = java.security.SecureRandom()
        return (1..length).map { ALPHABET[r.nextInt(ALPHABET.length)] }.joinToString("")
    }
}

// ------------------------------------------------------------------ runtime status

enum class EngineState { STOPPED, STARTING, RUNNING, FAILED, UNKNOWN }

data class Client(
    val mac: String,
    val groupId: String,
    val ip: String?,
    val hostname: String?,
    val connectedSinceEpoch: Long,
    /** Bytes the device sent (its upload) this connection. */
    val uploadBytes: Long,
    /** Bytes sent to the device (its download) this connection; null if the driver doesn't report it. */
    val downloadBytes: Long? = null,
    /** Average received signal strength in dBm; null if unknown. */
    val rssi: Int? = null,
    /** PHY rate of the last frame phone -> device / device -> phone, kbit/s. */
    val linkDownKbps: Long? = null,
    val linkUpKbps: Long? = null,
    /** Current throughput in bytes/s, computed by the app from successive samples. */
    val uploadRate: Long = 0,
    val downloadRate: Long = 0,
) {
    val totalBytes: Long get() = uploadBytes + (downloadBytes ?: 0)
}

/** What [EngineState.STARTING] is: a start, or (with a reason) the engine's own restart after the device slept. */
fun startingText(reason: String): String = if (reason.isBlank()) "Starting..." else "Starting again by itself..."

data class EngineStatus(
    val state: EngineState = EngineState.UNKNOWN,
    /** Why the engine is in FAILED state (from the engine), if known; in STARTING: why it starts the hotspot again by itself. */
    val reason: String = "",
    /** The interface the hotspot runs on (while it doesn't, maybe the config's value: [RadioIface]). */
    val iface: String = "",
    /** Root engine: what [iface] is, "builtin" or "usb" (a USB Wi-Fi adapter); empty = not said. */
    val radio: String = "",
    val upstream: String = "",
    /** Tailscale VPN interface the engine routes to (empty = not connected / not used). */
    val tailscale: String = "",
    /** md5 of the config files the running engine uses (empty when not running). */
    val configSum: String = "",
    val hostapdAlive: Boolean = false,
    val dhcpAlive: Boolean = false,
    val daemonAlive: Boolean = false,
    val clients: List<Client> = emptyList(),
    val log: List<String> = emptyList(),
    /** Version of SegAP's own Tailscale binaries on the phone (empty = not installed). */
    val tailscaleVersion: String = "",
    /** How the root engine runs those: "ns" in network namespaces, "main" on a kernel without them (car head units). */
    val tailscaleMode: String = "",
    /** Per group using an exit node: whether its traffic currently goes through it. */
    val exits: List<ExitStatus> = emptyList(),
    /** Per group shared with the tailnet: whether its subnet route is approved. */
    val subnets: List<SubnetStatus> = emptyList(),
    /** Frequency the hotspot runs on (MHz; Shizuku engine only, 0 = unknown). */
    val frequencyMhz: Int = 0,
    /** Channel width in use, from the driver (root engine); 0 = unknown. */
    val bandwidthMhz: Int = 0,
    /** Transmit power limit in effect (dBm), from the driver; 0 = none; null = unknown. */
    val txPowerDbm: Int? = null,
    /** What the phone's own hotspot supports (Shizuku engine only; null with root). */
    val phoneHotspot: PhoneHotspotSupport? = null,
    /** [ShizukuConfigPrint] of the phone hotspot's live settings (Shizuku engine only). */
    val liveConfigPrint: String = "",
    /** Root engine: the access policy share its firewall runs (its rev; null = none, e.g. the hotspot is off). */
    val aclRev: String? = null,
    /** "<rule id>: <why>" for parts of the share the engine couldn't apply now (a client without an address...). */
    val aclSkipped: List<String> = emptyList(),
    /** Why the engine couldn't apply the share at all ("" = it could). */
    val aclError: String = "",
    /** Root engine: every group's Tailscale instance (exit node / shared subnet) and who it is in the tailnet. */
    val tsNodes: List<TsNodeStatus> = emptyList(),
) {
    val onUsbRadio: Boolean get() = radio == "usb"

    /** On the air, or on its way back by the engine's own restart after a sleep: changed settings have to reach it. */
    val onOrComingBack: Boolean get() = state == EngineState.RUNNING || (state == EngineState.STARTING && reason.isNotBlank())

    fun exit(groupId: String): ExitStatus? = exits.firstOrNull { it.groupId == groupId }
    fun subnet(groupId: String): SubnetStatus? = subnets.firstOrNull { it.groupId == groupId }
    fun tsNode(groupId: String): TsNodeStatus? = tsNodes.firstOrNull { it.groupId == groupId }

    companion object {
        fun parse(output: String): EngineStatus {
            var s = EngineStatus()
            val clients = mutableListOf<Client>()
            val log = mutableListOf<String>()
            val exits = mutableListOf<ExitStatus>()
            val subnets = mutableListOf<SubnetStatus>()
            val aclSkipped = mutableListOf<String>()
            val tsNodes = mutableListOf<TsNodeStatus>()
            var inLog = false
            for (raw in output.lineSequence()) {
                val line = raw.trimEnd()
                when {
                    line == "LOG_BEGIN" -> inLog = true
                    line == "LOG_END" -> inLog = false
                    inLog -> if (line.isNotBlank()) log += line
                    line.startsWith("CLIENT ") -> {
                        // CLIENT <mac> <group> <ip|-> <hostname|-> <since-epoch> <upload-bytes>
                        //        [<download-bytes|-> <rssi-dbm|-> <link-down-kbps|-> <link-up-kbps|->]
                        val p = line.split(" ")
                        fun opt(i: Int) = p.getOrNull(i)?.takeIf { it != "-" }
                        if (p.size >= 7) clients += Client(
                            mac = p[1], groupId = p[2],
                            ip = p[3].takeIf { it != "-" }, hostname = p[4].takeIf { it != "-" && it != "*" },
                            connectedSinceEpoch = p[5].toLongOrNull() ?: 0, uploadBytes = p[6].toLongOrNull() ?: 0,
                            downloadBytes = opt(7)?.toLongOrNull(),
                            rssi = opt(8)?.toIntOrNull()?.takeIf { it in -120..0 },
                            linkDownKbps = opt(9)?.toLongOrNull(),
                            linkUpKbps = opt(10)?.toLongOrNull(),
                        )
                    }
                    line.startsWith("EXIT ") -> {
                        // EXIT <group> <active|fallback> <tailscale backend state|-> <exit node ip>
                        val p = line.split(" ")
                        if (p.size >= 5) exits += ExitStatus(
                            groupId = p[1], active = p[2] == "active",
                            backendState = p[3].takeIf { it != "-" } ?: "", nodeIp = p[4],
                        )
                    }
                    line.startsWith("TSNODE ") -> {
                        // TSNODE <group> <state|down> <node id|-> <tailnet ip|-> <host name|-> <exit node online 0|1|->
                        val p = line.split(" ")
                        fun opt(i: Int) = p.getOrNull(i)?.takeIf { it != "-" && it.isNotEmpty() }
                        if (p.size >= 3) tsNodes += TsNodeStatus(
                            groupId = p[1], state = p[2], nodeId = opt(3), ip = opt(4), hostname = opt(5),
                            exitOnline = opt(6)?.let { it == "1" },
                        )
                    }
                    line.startsWith("TSNODEURL ") -> {
                        val p = line.split(" ")
                        if (p.size >= 3 && p[2].startsWith("https://")) {
                            val i = tsNodes.indexOfFirst { it.groupId == p[1] }
                            if (i >= 0) tsNodes[i] = tsNodes[i].copy(authUrl = p[2])
                        }
                    }
                    line.startsWith("TSNODEERR ") -> {
                        // TSNODEERR <group> <why it can't start>
                        val p = line.split(" ", limit = 3)
                        val i = tsNodes.indexOfFirst { it.groupId == p.getOrNull(1) }
                        if (i >= 0) tsNodes[i] = tsNodes[i].copy(error = p.getOrNull(2)?.trim()?.ifEmpty { null })
                    }
                    // ACL_SKIP <rule id>: <why>
                    line.startsWith("ACL_SKIP ") -> line.removePrefix("ACL_SKIP ").trim().takeIf { it.isNotEmpty() }?.let { aclSkipped += it }
                    line.startsWith("SUBNET ") -> {
                        // SUBNET <group> <subnet> <approved 0|1> <tailscale backend state|->
                        val p = line.split(" ")
                        if (p.size >= 5) subnets += SubnetStatus(
                            groupId = p[1], subnet = p[2], approved = p[3] == "1",
                            backendState = p[4].takeIf { it != "-" } ?: "",
                        )
                    }
                    line.contains('=') -> {
                        val (k, v) = line.split('=', limit = 2)
                        s = when (k) {
                            "STATE" -> s.copy(state = when (v) {
                                "running" -> EngineState.RUNNING
                                "starting" -> EngineState.STARTING
                                "failed" -> EngineState.FAILED
                                "stopped" -> EngineState.STOPPED
                                else -> EngineState.UNKNOWN
                            })
                            "REASON" -> s.copy(reason = v)
                            "IFACE" -> s.copy(iface = v)
                            "RADIO" -> s.copy(radio = v.trim())
                            "UPSTREAM" -> s.copy(upstream = v)
                            "TAILSCALE" -> s.copy(tailscale = v)
                            "CFGSUM" -> s.copy(configSum = v)
                            "HOSTAPD" -> s.copy(hostapdAlive = v == "1")
                            "DHCP" -> s.copy(dhcpAlive = v == "1")
                            "DAEMON" -> s.copy(daemonAlive = v == "1")
                            "TSBIN" -> s.copy(tailscaleVersion = v)
                            "TSMODE" -> s.copy(tailscaleMode = v.trim())
                            "FREQ" -> s.copy(frequencyMhz = v.toIntOrNull() ?: 0)
                            "CHANBW" -> s.copy(bandwidthMhz = v.toIntOrNull() ?: 0)
                            "TXPWR" -> s.copy(txPowerDbm = v.toIntOrNull())
                            "SHZ_CONF" -> s.copy(liveConfigPrint = v)
                            "ACL_REV" -> s.copy(aclRev = v.trim().ifEmpty { null })
                            "ACL_ERR" -> s.copy(aclError = v.trim())
                            "SHZ_MAXCLIENTS" -> s.copy(phoneHotspot = (s.phoneHotspot ?: PhoneHotspotSupport()).copy(maxClients = v == "1"))
                            "SHZ_BLOCK" -> s.copy(phoneHotspot = (s.phoneHotspot ?: PhoneHotspotSupport()).copy(blocking = v == "1"))
                            "SHZ_ISOLATION" -> s.copy(phoneHotspot = (s.phoneHotspot ?: PhoneHotspotSupport()).copy(isolation = v == "1"))
                            "SHZ_SAMSUNG" -> s.copy(phoneHotspot = (s.phoneHotspot ?: PhoneHotspotSupport()).copy(samsung = v == "1"))
                            "SHZ_5GHZ" -> s.copy(phoneHotspot = (s.phoneHotspot ?: PhoneHotspotSupport())
                                .copy(channels5 = v.split(',').mapNotNull { it.trim().toIntOrNull() }))
                            else -> s
                        }
                    }
                }
            }
            return s.copy(clients = clients, log = log, exits = exits, subnets = subnets, aclSkipped = aclSkipped.distinct(), tsNodes = tsNodes)
        }
    }
}

/** What the phone's own hotspot can do (reported by the Shizuku engine). */
/**
 * Fingerprint of the phone hotspot's name, password and hidden flag: the Shizuku service reports it for the live
 * settings, the app computes it for the config it applied. Different = the hotspot no longer runs SegAP's settings.
 */
object ShizukuConfigPrint {
    fun of(ssid: String?, passphrase: String?, hidden: Boolean): String {
        val md = java.security.MessageDigest.getInstance("SHA-256")
        val bytes = md.digest("${ssid ?: ""}\u0000${passphrase ?: ""}\u0000$hidden".toByteArray())
        return bytes.take(8).joinToString("") { "%02x".format(it) }
    }

    fun of(c: HotspotConfig): String = of(c.ssid, c.shizukuNetwork()?.password, c.hidden)
}

data class PhoneHotspotSupport(
    val maxClients: Boolean = false,
    /** Android's block list (needs the driver's "client force disconnect"). */
    val blocking: Boolean = false,
    /** Devices on the hotspot can't reach each other. */
    val isolation: Boolean = false,
    val samsung: Boolean = false,
    /** 5 GHz channels allowed for a hotspot here (empty = none or unknown). */
    val channels5: List<Int> = emptyList(),
)

/**
 * Engine's view of one group's Tailscale instance: its state (tailscaled's BackendState, or "down"), and who it is in
 * the tailnet as of its last sign-in seen (kept while it is down: the management server matches its machine by it).
 */
data class TsNodeStatus(
    val groupId: String,
    val state: String,
    val nodeId: String? = null,
    val ip: String? = null,
    val hostname: String? = null,
    /** The group's exit node is online (null: no exit node, or not known). */
    val exitOnline: Boolean? = null,
    /** The login link while it waits for a login. */
    val authUrl: String? = null,
    /** Why it can't start (null: it can, or the engine doesn't say). */
    val error: String? = null,
)

/** Engine's view of one group shared with the tailnet (as of its watchdog's last pass). */
data class SubnetStatus(
    val groupId: String,
    val subnet: String,
    /** The tailnet approved the route and this instance serves it. */
    val approved: Boolean,
    val backendState: String,
)

/** Engine's view of one exit-node group (as of its watchdog's last pass, every few seconds). */
data class ExitStatus(
    val groupId: String,
    /**
     * The group's internet goes through the exit node right now, or waits for it for a moment ([backendState] isn't
     * Running then); else: normal internet.
     */
    val active: Boolean,
    /** Tailscale state of the group's instance: Running, NeedsLogin, Starting, down... */
    val backendState: String,
    val nodeIp: String,
)

/** A device in the tailnet that offers itself as exit node. */
data class ExitNodeOption(val name: String, val ip: String, val online: Boolean, val os: String)

/** State of one group's Tailscale instance, from "mh_engine.sh ts-status". */
data class TailscaleInstance(
    /** Tailscale's BackendState (Running, NeedsLogin, Starting, Stopped...), "down" = not running, "" = unknown. */
    val backendState: String = "",
    /** Login URL while [backendState] is NeedsLogin. */
    val authUrl: String = "",
    val selfName: String = "",
    val selfIp: String = "",
    val exitNodes: List<ExitNodeOption> = emptyList(),
    /** Exit node the instance currently uses (from its own status) and whether it's reachable. */
    val currentExitIp: String = "",
    val currentExitOnline: Boolean = false,
    /** Subnet routes the tailnet approved for this instance (and it serves). */
    val approvedRoutes: List<String> = emptyList(),
    val error: String = "",
) {
    val running: Boolean get() = backendState == "Running"
    val needsLogin: Boolean get() = backendState == "NeedsLogin"
    /** Signed in, but the tailnet requires an admin to approve new devices. */
    val needsApproval: Boolean get() = backendState == "NeedsMachineAuth"

    companion object {
        fun parse(output: String): TailscaleInstance {
            var t = TailscaleInstance()
            val json = StringBuilder()
            var inJson = false
            for (raw in output.lineSequence()) {
                val line = raw.trimEnd()
                when {
                    line == "JSON_BEGIN" -> inJson = true
                    line == "JSON_END" -> inJson = false
                    inJson -> json.appendLine(line)
                    line.startsWith("TSSTATE=") -> t = t.copy(backendState = line.substringAfter('='))
                    line.startsWith("TSAUTH=") -> t = t.copy(authUrl = line.substringAfter('='))
                    line.startsWith("TSERR=") -> t = t.copy(error = line.substringAfter('='))
                    line.startsWith("ERROR") -> t = t.copy(error = line.substringAfter(':').trim())
                }
            }
            if (json.isBlank()) return t
            return runCatching { fromStatusJson(org.json.JSONObject(json.toString()), t) }.getOrDefault(t)
        }

        /** Reads what the app shows from "tailscale status --json". */
        private fun fromStatusJson(o: org.json.JSONObject, base: TailscaleInstance): TailscaleInstance {
            fun ipv4(node: org.json.JSONObject?): String {
                val ips = node?.optJSONArray("TailscaleIPs") ?: return ""
                return (0 until ips.length()).map { ips.optString(it).substringBefore('/') }.firstOrNull { '.' in it } ?: ""
            }
            fun displayName(node: org.json.JSONObject): String =
                node.optString("DNSName").substringBefore('.').ifBlank { node.optString("HostName") }
            val self = o.optJSONObject("Self")
            val nodes = mutableListOf<ExitNodeOption>()
            o.optJSONObject("Peer")?.let { peers ->
                for (key in peers.keys()) {
                    val p = peers.optJSONObject(key) ?: continue
                    if (!p.optBoolean("ExitNodeOption")) continue
                    val ip = ipv4(p)
                    if (ip.isBlank()) continue
                    nodes += ExitNodeOption(displayName(p), ip, p.optBoolean("Online"), p.optString("OS"))
                }
            }
            val exit = o.optJSONObject("ExitNodeStatus")
            return base.copy(
                backendState = o.optString("BackendState").ifBlank { base.backendState },
                authUrl = o.optString("AuthURL").ifBlank { base.authUrl },
                selfName = self?.let { displayName(it) } ?: "",
                selfIp = ipv4(self),
                exitNodes = nodes.sortedWith(compareBy({ !it.online }, { it.name.lowercase() })),
                currentExitIp = ipv4(exit),
                currentExitOnline = exit?.optBoolean("Online") ?: false,
                approvedRoutes = self?.optJSONArray("PrimaryRoutes")?.let { r -> (0 until r.length()).map { r.optString(it) } } ?: emptyList(),
            )
        }
    }
}
