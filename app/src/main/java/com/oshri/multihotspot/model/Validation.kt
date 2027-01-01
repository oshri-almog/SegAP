package com.oshri.multihotspot.model

object Validation {

    const val MAX_GROUPS = 8
    const val MAX_CLIENTS = 10 // Samsung's driver reports maxClient=10
    /** The engine has four routing tables (61000-61003) for USB links. */
    const val MAX_USB_LINKS = 4
    private val TAILNET = Ipv4.parse("100.64.0.0")!!
    private val SERIAL = Regex("^[0-9A-F]{12}$")

    fun ssid(ssid: String): String? = when {
        ssid.isEmpty() -> "Network name is empty"
        ssid.toByteArray(Charsets.UTF_8).size > 32 -> "Network name is longer than 32 bytes"
        else -> null
    }

    fun password(pw: String): String? = when {
        pw.length < 8 -> "Password must be at least 8 characters"
        pw.length > 63 -> "Password must be at most 63 characters"
        pw.any { it.code < 32 || it.code > 126 } -> "Use plain ASCII characters only"
        pw.first() == ' ' || pw.last() == ' ' -> "Password can't start or end with a space"
        else -> null
    }

    /**
     * The phone's own address and prefix on a subnet it serves (a group, or a PHONE_ROUTER USB link): the same rules
     * for both, so a link can't get a subnet a group couldn't.
     */
    private fun gateway(gateway: String, prefix: Int): List<String> {
        val errors = mutableListOf<String>()
        if (prefix !in 16..30) errors += "Prefix must be between /16 and /30"
        val gw = Ipv4.parse(gateway) ?: return errors + "Gateway is not a valid IPv4 address"
        if (!Ipv4.isPrivate(gw)) errors += "Gateway must be a private address (10.x, 172.16-31.x, 192.168.x)"
        val p = prefix.coerceIn(0, 32)
        if (gw == Ipv4.network(gw, p) || gw == Ipv4.broadcast(gw, p)) errors += "Gateway can't be the network or broadcast address"
        return errors
    }

    /** Returns field-level problems for one group (empty list = valid). */
    fun group(g: Group): List<String> {
        val errors = mutableListOf<String>()
        if (g.name.isBlank()) errors += "Name is empty"
        password(g.password)?.let { errors += it }
        errors += gateway(g.gateway, g.prefix)
        val gw = Ipv4.parse(g.gateway) ?: return errors
        val net = Ipv4.network(gw, g.prefix)
        val bc = Ipv4.broadcast(gw, g.prefix)
        val ds = Ipv4.parse(g.dhcpStart)
        val de = Ipv4.parse(g.dhcpEnd)
        if (ds == null || de == null) {
            errors += "DHCP range is not valid"
        } else {
            if (!Ipv4.inSubnet(ds, gw, g.prefix) || !Ipv4.inSubnet(de, gw, g.prefix)) errors += "DHCP range must be inside ${g.networkCidr}"
            else if (ds > de) errors += "DHCP start must be before DHCP end"
            else if (ds == net || de == bc) errors += "DHCP range can't include the network or broadcast address"
            else if (gw in ds..de) errors += "Gateway must be outside the DHCP range"
        }
        if (g.leaseHours !in 1..168) errors += "Lease time must be 1-168 hours"
        if (!Ipv4.isValid(g.dns1)) errors += "DNS 1 is not a valid IPv4 address"
        if (g.dns2.isNotBlank() && !Ipv4.isValid(g.dns2)) errors += "DNS 2 is not a valid IPv4 address"
        if (g.usesExitNode) {
            val ip = Ipv4.parse(g.exitNodeIp)
            if (ip == null || !Ipv4.inSubnet(ip, TAILNET, 10)) errors += "Exit node must be a Tailscale address (100.64.0.0/10)"
            if (!g.internet) errors += "An exit node needs Internet access turned on"
            // DNS must go through the exit node too: Tailscale DNS (100.100.100.100) would be answered by the phone's
            // Tailscale app over the phone's own connection, and private addresses aren't forwarded to the exit node.
            listOf(g.dns1, g.dns2).filter { it.isNotBlank() }.forEach { d ->
                val a = Ipv4.parse(d)
                if (a != null && !Ipv4.isPublic(a)) errors += "With an exit node, use public DNS servers (like 1.1.1.1): $d wouldn't go through it"
            }
        }
        return errors
    }

    /**
     * What has to be fixed before starting. Only the networks that are switched on count; the Shizuku engine runs
     * just the first of them (no fixed IPs, no access to others).
     */
    fun forStart(c: HotspotConfig, shizuku: Boolean): List<String> {
        if (c.groups.isNotEmpty() && c.groups.none { it.enabled }) return listOf("All networks are switched off - switch one on (Networks tab)")
        // USB links never block the hotspot: they run apart from it and are checked when saved (usbLinks()). A group's
        // access to a link isn't the hotspot's business either.
        val a = c.active().let { a ->
            a.copy(usbLinks = emptyList(), groups = a.groups.map { it.copy(canReach = it.canReach.filter { id -> a.groups.any { g -> g.id == id } }) })
        }
        return config(if (shizuku) a.copy(groups = a.groups.take(1).map { it.copy(canReach = emptyList()) }, staticLeases = emptyList()) else a)
    }

    /**
     * A whole config saved in one go (the management server's config.put), checked as the app's editors check each
     * part before saving it: every network, switched on or not (the network editor checks each one; [forStart] only
     * the ones that run), ids well-formed and unique, at most [MAX_GROUPS] networks; and the profiles (unique ids,
     * names, Wi-Fi names). USB links are [usbLinks]' business. Empty list = OK to save.
     */
    fun forSave(c: HotspotConfig): List<String> {
        val errors = config(c).toMutableList()
        // The one in use after the save (syncedProfiles: the first when activeProfile names none).
        val inUse = (c.profiles.firstOrNull { it.id == c.activeProfile } ?: c.profiles.firstOrNull())?.id
        c.profiles.filter { it.id.isBlank() }.forEach { errors += "Profile ${it.name}: no id" }
        c.profiles.groupBy { it.id }.filter { it.key.isNotBlank() && it.value.size > 1 }.keys.forEach { errors += "Duplicate profile id $it" }
        c.profiles.forEachIndexed { i, p ->
            val label = "Profile ${p.name.ifBlank { p.id }}"
            // Duplicate names are reported once, on the second.
            profileName(p.name, c.profiles.take(i).map { it.name })?.let { errors += "$label: $it" }
            // The profile in use takes the config's own settings (checked above) when saved.
            if (p.id == inUse) return@forEachIndexed
            ssid(p.ssid)?.let { errors += "$label: $it" }
            radioIface(p.iface, p.wifiMode)?.let { errors += "$label: $it" }
        }
        return errors.distinct()
    }

    /** Profile names: not blank, unique (ignoring case). */
    fun profileName(name: String, others: List<String>): String? = when {
        name.isBlank() -> "Give the profile a name"
        name.trim().length > 30 -> "At most 30 characters"
        others.any { it.equals(name.trim(), ignoreCase = true) } -> "There is already a profile with that name"
        else -> null
    }

    /** The hotspot's Wi-Fi adapter ([RadioIface]) with what the phone's own Wi-Fi does meanwhile. */
    fun radioIface(iface: String, wifiMode: WifiMode): String? = when {
        !RadioIface.valid(iface) -> "Unknown radio interface $iface"
        iface == RadioIface.PHONE_WIFI && wifiMode != WifiMode.OFF -> "Using wlan0 requires turning the phone's Wi-Fi off"
        else -> null
    }

    /** Whole-config check. Returns human-readable problems (empty list = OK to start). */
    fun config(c: HotspotConfig): List<String> {
        val errors = mutableListOf<String>()
        ssid(c.ssid)?.let { errors += it }
        // 0 = automatic
        if (c.channel != 0 && c.channel !in HotspotConfig.CHANNELS_24GHZ) errors += "Channel must be 1-13"
        if (c.channel5 != 0 && c.channel5 !in HotspotConfig.CHANNELS_5GHZ) errors += "5 GHz channel ${c.channel5} isn't supported"
        if (c.txPower != 0 && c.txPower !in HotspotConfig.TX_POWERS) errors += "Transmit power ${c.txPower} dBm isn't one of the choices"
        if (c.maxClients !in 1..MAX_CLIENTS) errors += "Max devices must be 1-$MAX_CLIENTS"
        if (Mac.normalize(c.bssid) == null) errors += "Invalid BSSID"
        radioIface(c.iface, c.wifiMode)?.let { errors += it }
        if (c.groups.isEmpty()) errors += "Add at least one network"
        if (c.groups.size > MAX_GROUPS) errors += "At most $MAX_GROUPS networks"

        c.groups.forEach { g -> group(g).forEach { errors += "${g.name}: $it" } }
        c.groups.forEach { g ->
            // A USB link id is a network too (the group editor saves access to links); forStart() leaves links out.
            g.canReach.filter { id -> id == g.id || (c.groups.none { it.id == id } && c.usbLinks.none { it.id == id }) }
                .forEach { errors += "${g.name}: allowed to reach a network that no longer exists" }
        }

        c.groups.groupBy { it.id }.filter { it.value.size > 1 }.keys.forEach { errors += "Duplicate network id $it" }
        c.groups.filter { !it.id.matches(Regex("^[a-z0-9]{1,16}$")) }.forEach { errors += "${it.name}: bad internal id" }
        c.groups.groupBy { it.password }.filter { it.value.size > 1 }.values.forEach { dup ->
            errors += "${dup.joinToString(" & ") { it.name }} use the same password - each network needs its own"
        }
        for (i in c.groups.indices) for (j in i + 1 until c.groups.size) {
            val a = c.groups[i]; val b = c.groups[j]
            val ga = Ipv4.parse(a.gateway) ?: continue
            val gb = Ipv4.parse(b.gateway) ?: continue
            if (Ipv4.overlaps(ga, a.prefix, gb, b.prefix)) errors += "${a.name} and ${b.name} have overlapping subnets"
        }

        c.staticLeases.forEach { l ->
            val g = c.group(l.groupId)
            val ip = Ipv4.parse(l.ip)
            when {
                Mac.normalize(l.mac) == null -> errors += "Fixed IP: '${l.mac}' is not a MAC address"
                // The phone runs no DHCP server on a USB link (PHONE_ROUTER: the RC32's address is static).
                g == null && c.usbLink(l.groupId) != null -> errors += "Fixed IP for ${l.mac}: fixed IPs are only for Wi-Fi networks"
                g == null -> errors += "Fixed IP for ${l.mac}: its network no longer exists"
                ip == null -> errors += "Fixed IP for ${l.mac}: '${l.ip}' is not valid"
                !Ipv4.inSubnet(ip, Ipv4.parse(g.gateway) ?: 0, g.prefix) -> errors += "Fixed IP ${l.ip} is outside ${g.name} (${g.networkCidr})"
                l.ip == g.gateway -> errors += "Fixed IP ${l.ip} is the gateway of ${g.name}"
            }
        }
        c.staticLeases.groupBy { it.ip }.filter { it.value.size > 1 }.keys.forEach { errors += "Fixed IP $it is used twice" }
        c.staticLeases.groupBy { Mac.normalize(it.mac) }.filter { it.key != null && it.value.size > 1 }.keys
            .forEach { errors += "Device $it has more than one fixed IP" }
        c.blockedMacs.filter { Mac.normalize(it) == null }.forEach { errors += "Blocked device '$it' is not a MAC address" }
        return errors
    }

    /**
     * USB link problems (empty list = OK to save). Separate from [config] and [forStart] on purpose: a link (say one
     * a group edit now overlaps) must never stop the hotspot from starting. Run when a link or a group is saved and
     * before a link's direction changes. Each problem starts with "<link name>: " (its id if the name is empty).
     */
    fun usbLinks(c: HotspotConfig): List<String> {
        val errors = mutableListOf<String>()
        val links = c.usbLinks
        if (links.size > MAX_USB_LINKS) errors += "At most $MAX_USB_LINKS USB links"
        val allIds = c.groups.map { it.id } + links.map { it.id }
        // Subnets the phone routes for: groups, PHONE_ROUTER links (by link index), and the networks behind each RC32
        // (valid ones only, so one typo doesn't also report an overlap with everything).
        class Net(val link: Int, val text: String, val ip: Long, val prefix: Int)
        val groupNets = c.groups.mapNotNull { g -> Ipv4.parse(g.gateway)?.let { Net(-1, g.name, it, g.prefix) } }
        val phoneNets = links.indices.filter { links[it].isPhoneRouter && links[it].prefix in 16..30 }
            .mapNotNull { i -> Ipv4.parse(links[i].gateway)?.let { Net(i, links[i].networkCidr, it, links[i].prefix) } }
        val remotes = links.indices.flatMap { i ->
            links[i].remoteSubnets.filter { remoteSubnet(it) == null }.distinct()
                .map { s -> Ipv4.parseCidr(s)!!.let { (ip, p) -> Net(i, s.trim(), ip, p) } }
        }
        fun Net.overlaps(o: Net) = Ipv4.overlaps(ip, prefix, o.ip, o.prefix)

        links.forEachIndexed { i, l ->
            val name = label(l)
            fun err(msg: String) { errors += "$name: $msg" }
            if (l.name.isBlank()) err("Name is empty")
            if (!l.id.matches(Regex("^[a-z0-9]{1,16}$"))) err("bad internal id")
            if (allIds.count { it == l.id } > 1 && links.indexOfFirst { it.id == l.id } == i) err("internal id ${l.id} is used twice")
            if (!l.serial.matches(SERIAL)) err("'${l.serial}' is not an RC32 serial number (12 hex digits)")
            // Pairs are reported once, on the first of the two.
            links.drop(i + 1).filter { it.serial == l.serial }.forEach { err("is the same RC32 as ${label(it)} - each RC32 has one USB link") }
            l.canReach.filter { id -> id == l.id || id !in allIds }.forEach { _ -> err("allowed to reach a network that no longer exists") }

            l.remoteSubnets.groupBy { it.trim() }.filter { it.value.size > 1 }.keys.forEach { err("network behind the RC32 $it is listed twice") }
            l.remoteSubnets.forEach { s -> remoteSubnet(s)?.let { err(it) } }
            remotes.filter { it.link == i }.forEach { r ->
                groupNets.filter { r.overlaps(it) }.forEach { err("network behind the RC32 ${r.text} overlaps ${it.text}") }
                phoneNets.filter { r.overlaps(it) }.forEach {
                    err("network behind the RC32 ${r.text} overlaps " + if (it.link == i) "the link's own subnet" else label(links[it.link]))
                }
                // Two RC32s can't both be the way to the same network (one route per subnet).
                remotes.filter { it.link > i && r.overlaps(it) }
                    .forEach { err("network behind the RC32 ${r.text} overlaps ${it.text} behind ${label(links[it.link])}") }
            }
            if (l.managedHalow && !l.isPhoneRouter) err("a managed HaLow network needs \"Phone is the router\"")
            if (!l.isPhoneRouter) return@forEachIndexed

            // A managed HaLow network has no NAT on the RC32: its devices go out through the phone's.
            if (l.managedHalow && !l.internet && !l.tailscale) {
                err("a managed HaLow network needs Internet access or Reach your tailnet (its devices go out through the phone)")
            }
            // PHONE_ROUTER: the phone serves the link's subnet (like a group) and the RC32 has a static address in it.
            gateway(l.gateway, l.prefix).forEach { err(it) }
            val gw = Ipv4.parse(l.gateway)
            val peer = Ipv4.parse(l.peerIp)
            if (peer == null) err("RC32 address is not a valid IPv4 address")
            if (gw != null && peer != null && l.prefix in 16..30) {
                when {
                    !Ipv4.inSubnet(peer, gw, l.prefix) -> err("RC32 address must be inside ${l.networkCidr}")
                    peer == gw -> err("RC32 address can't be the phone's address (the gateway)")
                    peer == Ipv4.network(gw, l.prefix) || peer == Ipv4.broadcast(gw, l.prefix) ->
                        err("RC32 address can't be the network or broadcast address")
                }
            }
            if (l.dns1.isNotBlank() && !Ipv4.isValid(l.dns1)) err("DNS 1 is not a valid IPv4 address")
            if (l.dns2.isNotBlank() && !Ipv4.isValid(l.dns2)) err("DNS 2 is not a valid IPv4 address")
            // Overlaps with the networks behind RC32s are reported with those networks (above).
            val own = phoneNets.firstOrNull { it.link == i } ?: return@forEachIndexed
            groupNets.filter { own.overlaps(it) }.forEach { err("subnet ${own.text} overlaps ${it.text}") }
            phoneNets.filter { it.link > i && own.overlaps(it) }.forEach { err("subnet ${own.text} overlaps ${label(links[it.link])}") }
            if (rc32Default(own.ip, own.prefix)) {
                err("${l.networkCidr} is in a range RC32 boards use for their own networks (192.168.4, 110, 150 and 170-249) - pick another subnet")
            }
        }
        return errors
    }

    /**
     * Not errors, but worth showing: a group in 192.168.170-249.x while the phone gets its address from an RC32. Each
     * RC32 picks its USB network in that range, and the link stops working if it picks the group's subnet.
     */
    fun usbWarnings(c: HotspotConfig): List<String> {
        if (c.usbLinks.none { it.enabled && !it.isPhoneRouter }) return emptyList()
        return c.groups.filter { g ->
            val gw = Ipv4.parse(g.gateway) ?: return@filter false
            (170..249).any { Ipv4.overlaps(gw, g.prefix.coerceIn(0, 32), Ipv4.parse("192.168.$it.0")!!, 24) }
        }.map { "${it.name}: ${it.networkCidr} is in the range RC32 boards pick their USB network from (192.168.170-249.x) - if an RC32 picks the same one, its USB link can't work" }
    }

    /** A network behind an RC32: a private subnet, /16../30, written as its network address. */
    private fun remoteSubnet(s: String): String? {
        val (ip, p) = Ipv4.parseCidr(s) ?: return "network behind the RC32 '$s' is not a subnet (like 192.168.150.0/24)"
        return when {
            p !in 16..30 -> "network behind the RC32 $s: prefix must be between /16 and /30"
            !Ipv4.isPrivate(ip) -> "network behind the RC32 $s must be private (10.x, 172.16-31.x, 192.168.x)"
            Ipv4.network(ip, p) != ip -> "network behind the RC32 $s: use its network address (${Ipv4.format(Ipv4.network(ip, p))}/$p)"
            else -> null
        }
    }

    private fun rc32Default(net: Long, prefix: Int): Boolean =
        UsbLink.RC32_LAN_OCTETS.any { Ipv4.overlaps(net, prefix, Ipv4.parse("192.168.$it.0")!!, 24) }

    private fun label(l: UsbLink) = l.name.ifBlank { l.id }
}
