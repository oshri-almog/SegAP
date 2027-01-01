package com.oshri.multihotspot.data

import com.oshri.multihotspot.engine.EngineMode
import com.oshri.multihotspot.model.Acl
import com.oshri.multihotspot.model.Addressing
import com.oshri.multihotspot.model.AclAction
import com.oshri.multihotspot.model.AclRule
import com.oshri.multihotspot.model.AclRules
import com.oshri.multihotspot.model.AclSelector
import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.HotspotProfile
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.MacMode
import com.oshri.multihotspot.model.StaticLease
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.model.WifiMode
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** Persists [HotspotConfig] as JSON in the app's private files dir. */
class ConfigStore(private val file: File) {

    fun load(): HotspotConfig {
        if (!file.exists()) return HotspotConfig.default().also { save(it) }
        return try {
            val o = JSONObject(file.readText())
            // An access policy this version can't read never costs the config: it is dropped (the server sends it again).
            try { fromJson(o) } catch (e: Exception) { if (o.has("acl")) fromJson(o.apply { remove("acl") }) else throw e }
        } catch (e: Exception) {
            file.renameTo(File(file.parentFile, file.name + ".broken"))
            HotspotConfig.default().also { save(it) }
        }
    }

    fun save(c: HotspotConfig) {
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeText(toJson(c).toString(2))
        tmp.renameTo(file)
    }

    companion object {
        fun toJson(c: HotspotConfig): JSONObject = JSONObject().apply {
            put("ssid", c.ssid)
            put("channel", c.channel)
            put("hidden", c.hidden)
            put("maxClients", c.maxClients)
            put("bssid", c.bssid)
            put("iface", c.iface)
            put("wifiMode", c.wifiMode.name)
            put("strictIsolation", c.strictIsolation)
            put("groups", JSONArray().apply {
                c.groups.forEach { g ->
                    put(JSONObject().apply {
                        put("id", g.id); put("name", g.name); put("password", g.password)
                        put("gateway", g.gateway); put("prefix", g.prefix)
                        put("dhcpStart", g.dhcpStart); put("dhcpEnd", g.dhcpEnd)
                        put("leaseHours", g.leaseHours); put("internet", g.internet)
                        put("devicesSeeEachOther", g.devicesSeeEachOther)
                        put("dns1", g.dns1); put("dns2", g.dns2)
                        put("tailscale", g.tailscale)
                        put("canReach", JSONArray(g.canReach))
                        put("exitNodeIp", g.exitNodeIp); put("exitNodeName", g.exitNodeName)
                        put("shareSubnet", g.shareSubnet)
                        put("enabled", g.enabled)
                    })
                }
            })
            put("staticLeases", JSONArray().apply {
                c.staticLeases.forEach { l ->
                    put(JSONObject().apply { put("mac", l.mac); put("groupId", l.groupId); put("ip", l.ip); put("label", l.label) })
                }
            })
            put("blockedMacs", JSONArray(c.blockedMacs))
            put("band5", c.band5)
            put("channel5", c.channel5)
            put("txPower", c.txPower); put("bandwidth40", c.bandwidth40)
            if (c.keepWidth24) put("keepWidth24", true)
            put("macMode", c.macMode.name)
            c.engineMode?.let { put("engineMode", it.name) }
            put("profiles", JSONArray().apply {
                c.profiles.forEach { put(profileToJson(it)) }
            })
            put("activeProfile", c.activeProfile)
            put("usbLinks", JSONArray().apply { c.usbLinks.forEach { put(usbLinkToJson(it)) } })
            // Only a share with rules: a phone without one keeps the revision it had before shares existed.
            c.acl?.takeIf { it.rules.isNotEmpty() }?.let { put("acl", aclToJson(it)) }
            // The same for the address plan: only on a phone the server gave a block.
            c.addressing?.let { put("addressing", addressingToJson(it)) }
        }

        fun addressingToJson(a: Addressing): JSONObject =
            JSONObject().put("managed", a.managed).put("block", a.block).put("prefix", a.prefix)

        /**
         * The "addressing" key (server/ADDRESS-PLAN.md), read leniently: null for anything malformed (the key is
         * dropped, never the config; the server sends it again): a block that isn't a private IPv4 CIDR of /8 to /24,
         * a prefix outside it or past /24. "managed" defaults to false, "prefix" to 24.
         */
        fun addressingFromJson(o: JSONObject): Addressing? {
            val managed = when (val m = o.opt("managed")) {
                null, JSONObject.NULL -> false
                is Boolean -> m
                else -> return null
            }
            val block = (o.opt("block") as? String)?.trim() ?: return null
            val (blockIp, blockPrefix) = Ipv4.parseCidr(block) ?: return null
            // The networks' gateways must be private addresses (Validation.group).
            if (!Ipv4.isPrivate(blockIp)) return null
            val prefix = when (val p = o.opt("prefix")) {
                null, JSONObject.NULL -> 24
                is Int -> p
                is Long -> p.toInt()
                else -> return null
            }
            if (!Addressing.usable(blockPrefix, prefix)) return null
            return Addressing(managed, block, prefix)
        }

        /** The share as the server sent it, every key in one order (the config's revision hashes this text). */
        fun aclToJson(a: Acl): JSONObject = JSONObject().apply {
            put("rev", if (a.revIsNumber) a.rev.toLong() else a.rev)
            put("rules", JSONArray().apply {
                a.rules.forEach { r ->
                    put(JSONObject().apply {
                        put("id", r.id); put("action", r.action.word)
                        put("src", JSONArray().apply { r.src.forEach { put(selectorToJson(it)) } })
                        put("dst", JSONArray().apply { r.dst.forEach { put(selectorToJson(it)) } })
                        put("proto", r.proto)
                        put("ports", JSONArray(r.ports))
                    })
                }
            })
        }

        private fun selectorToJson(s: AclSelector): JSONObject = JSONObject().apply {
            s.group?.let { put("group", it) }
            s.mac?.let { put("mac", it) }
            s.ip?.let { put("ip", it) }
            s.link?.let { put("link", it) }
            s.cidr?.let { put("cidr", it) }
            if (s.self) put("self", true)
            if (s.internet) put("internet", true)
            s.tailnet?.let { put("tailnet", it) }
        }

        /**
         * The "acl" key (ACCESS-POLICY.md "The share's rules in full"). Strict: anything malformed throws an
         * [IllegalArgumentException] saying what (config.put refuses the config with it). null: no rules.
         */
        fun aclFromJson(o: JSONObject): Acl? {
            fun bad(msg: String): Nothing = throw IllegalArgumentException("acl: $msg")
            val revRaw = o.opt("rev")
            val rev = when (revRaw) {
                is String -> revRaw
                is Int, is Long -> revRaw.toString()
                else -> bad("rev must be a string or a whole number")
            }
            if (!AclRules.idOk(rev)) bad("rev '${rev.take(70)}' must be 1-64 letters, digits or . _ : # -")
            val arr = o.opt("rules") as? JSONArray ?: if (o.has("rules")) bad("rules must be a list") else JSONArray()
            val rules = (0 until arr.length()).map { i ->
                val r = arr.opt(i) as? JSONObject ?: bad("rule ${i + 1} is not an object")
                val id = r.opt("id") as? String ?: bad("rule ${i + 1} has no id")
                if (!AclRules.idOk(id)) bad("rule id '${id.take(70)}' must be 1-64 letters, digits or . _ : # -")
                fun bad2(msg: String): Nothing = bad("rule $id: $msg")
                val action = when (r.opt("action")) {
                    "allow" -> AclAction.ALLOW
                    "deny" -> AclAction.DENY
                    else -> bad2("action must be allow or deny")
                }
                val proto = when (val p = r.opt("proto")) {
                    null, JSONObject.NULL -> "any"
                    is String -> p.takeIf { it in AclRules.PROTOS } ?: bad2("proto '${p.take(20)}' must be any, tcp, udp, tcp udp or icmp")
                    else -> bad2("proto must be a string")
                }
                val ports = when (val p = r.opt("ports")) {
                    null, JSONObject.NULL -> emptyList()
                    is JSONArray -> (0 until p.length()).map { j ->
                        val v = p.opt(j) as? String ?: bad2("ports must be strings")
                        if (!AclRules.portOk(v)) bad2("port '${v.take(20)}' must be a port (1-65535) or a range like 8000-8100")
                        v
                    }
                    else -> bad2("ports must be a list")
                }
                if (ports.isNotEmpty() && proto !in listOf("tcp", "udp", "tcp udp")) bad2("ports need proto tcp, udp or tcp udp")
                fun selectors(key: String): List<AclSelector> {
                    val a = r.opt(key) as? JSONArray ?: bad2("$key must be a list")
                    if (a.length() == 0) bad2("$key is empty")
                    return (0 until a.length()).map { j ->
                        val so = a.opt(j) as? JSONObject ?: bad2("$key ${j + 1} is not an object")
                        selectorFromJson(so) { msg -> bad2("$key ${j + 1}: $msg") }
                    }
                }
                AclRule(id, action, selectors("src"), selectors("dst"), proto, ports)
            }
            if (rules.isEmpty()) return null
            return Acl(rev, rules, revIsNumber = revRaw !is String)
        }

        private fun selectorFromJson(o: JSONObject, bad: (String) -> Nothing): AclSelector {
            fun str(key: String): String? = when (val v = o.opt(key)) {
                null, JSONObject.NULL -> null
                is String -> v
                else -> bad("$key must be a string")
            }
            fun flag(key: String): Boolean = when (val v = o.opt(key)) {
                null, JSONObject.NULL, false -> false
                true -> true
                else -> bad("$key must be true")
            }
            val s = AclSelector(
                group = str("group"), mac = str("mac"), ip = str("ip"), link = str("link"), cidr = str("cidr"),
                self = flag("self"), internet = flag("internet"), tailnet = str("tailnet"),
            )
            val kinds = listOfNotNull(
                "group".takeIf { s.group != null }, "link".takeIf { s.link != null }, "self".takeIf { s.self },
                "internet".takeIf { s.internet }, "tailnet".takeIf { s.tailnet != null },
                "cidr".takeIf { s.cidr != null && s.link == null },
            )
            if (kinds.size != 1) bad(if (kinds.isEmpty()) "no group, link, self, internet, tailnet or cidr" else "more than one kind (${kinds.joinToString()})")
            if (s.group != null && !AclRules.netIdOk(s.group)) bad("group '${s.group.take(20)}' is not a network id")
            if (s.link != null && !AclRules.netIdOk(s.link)) bad("link '${s.link.take(20)}' is not a link id")
            if ((s.mac != null || s.ip != null) && s.group == null) bad("mac and ip belong to a group")
            if (s.mac != null && !AclRules.macOk(s.mac)) bad("mac '${s.mac.take(20)}' must be lowercase with colons")
            if (s.ip != null && Ipv4.parse(s.ip) == null && !AclRules.isIpv6(s.ip)) bad("ip '${s.ip.take(45)}' is not an address")
            if (s.ip != null && s.mac == null) bad("ip belongs to a client (mac)")
            s.cidr?.let { if (!AclRules.cidrOk(it)) bad("cidr '${it.take(50)}' is not an address or subnet") }
            s.tailnet?.let { if (!AclRules.cidrOk(it)) bad("tailnet '${it.take(50)}' is not an address or subnet") }
            return s
        }

        private fun macMode(s: String) = runCatching { MacMode.valueOf(s) }.getOrDefault(MacMode.RANDOM)

        /** null: saved before engines were per profile (the app fills in the old app-wide choice). */
        private fun engineMode(s: String) = runCatching { EngineMode.valueOf(s) }.getOrNull()

        fun profileToJson(pr: HotspotProfile): JSONObject = JSONObject().apply {
            put("id", pr.id); put("name", pr.name); put("ssid", pr.ssid); put("channel", pr.channel)
            put("hidden", pr.hidden); put("maxClients", pr.maxClients); put("bssid", pr.bssid)
            put("iface", pr.iface); put("wifiMode", pr.wifiMode.name); put("strictIsolation", pr.strictIsolation)
            put("band5", pr.band5); put("channel5", pr.channel5)
            put("txPower", pr.txPower); put("bandwidth40", pr.bandwidth40)
            if (pr.keepWidth24) put("keepWidth24", true)
            put("macMode", pr.macMode.name)
            pr.engineMode?.let { put("engineMode", it.name) }
        }

        fun usbLinkToJson(l: UsbLink): JSONObject = JSONObject().apply {
            put("id", l.id); put("name", l.name); put("serial", l.serial); put("mode", l.mode.name); put("enabled", l.enabled)
            put("gateway", l.gateway); put("prefix", l.prefix); put("peerIp", l.peerIp)
            put("dns1", l.dns1); put("dns2", l.dns2)
            put("internet", l.internet); put("tailscale", l.tailscale)
            put("canReach", JSONArray(l.canReach)); put("remoteSubnets", JSONArray(l.remoteSubnets))
            put("internetSource", l.internetSource); put("otherAppsMayReach", l.otherAppsMayReach)
            put("managedHalow", l.managedHalow)
        }

        /**
         * Every key is optional (the format grows); null for an entry that isn't a link at all (no id). The caller
         * skips those: a bad link must never cost the user the whole config, unlike a bad group.
         */
        fun usbLinkFromJson(l: JSONObject): UsbLink? {
            val id = l.optString("id", "").trim()
            if (id.isEmpty()) return null
            fun strings(key: String) = l.optJSONArray(key)?.let { a -> (0 until a.length()).map { a.optString(it, "") }.filter { it.isNotBlank() } } ?: emptyList()
            return UsbLink(
                id = id, name = l.optString("name", id), serial = l.optString("serial", ""),
                mode = runCatching { UsbLinkMode.valueOf(l.optString("mode")) }.getOrDefault(UsbLinkMode.RC32_ROUTER),
                enabled = l.optBoolean("enabled", true),
                gateway = l.optString("gateway", ""), prefix = l.optInt("prefix", 24), peerIp = l.optString("peerIp", ""),
                dns1 = l.optString("dns1", "1.1.1.1"), dns2 = l.optString("dns2", "8.8.8.8"),
                internet = l.optBoolean("internet", true), tailscale = l.optBoolean("tailscale", false),
                canReach = strings("canReach"), remoteSubnets = strings("remoteSubnets"),
                internetSource = l.optBoolean("internetSource", false),
                otherAppsMayReach = l.optBoolean("otherAppsMayReach", false),
                managedHalow = l.optBoolean("managedHalow", false),
            )
        }

        fun profileFromJson(p: JSONObject): HotspotProfile {
            val def = HotspotConfig.default()
            return HotspotProfile(
                id = p.getString("id"), name = p.getString("name"), ssid = p.getString("ssid"),
                channel = p.optInt("channel", def.channel), hidden = p.optBoolean("hidden", false),
                maxClients = p.optInt("maxClients", def.maxClients), bssid = p.optString("bssid", def.bssid),
                iface = p.optString("iface", def.iface),
                wifiMode = runCatching { WifiMode.valueOf(p.optString("wifiMode", "KEEP")) }.getOrDefault(WifiMode.KEEP),
                strictIsolation = p.optBoolean("strictIsolation", true),
                band5 = p.optBoolean("band5", false), channel5 = p.optInt("channel5", 0),
                txPower = p.optInt("txPower", 0), bandwidth40 = p.optBoolean("bandwidth40", false),
                keepWidth24 = p.optBoolean("keepWidth24", false),
                macMode = macMode(p.optString("macMode")),
                engineMode = engineMode(p.optString("engineMode")),
            )
        }

        fun fromJson(o: JSONObject): HotspotConfig {
            val def = HotspotConfig.default()
            val groups = o.optJSONArray("groups")?.let { arr ->
                (0 until arr.length()).map { i ->
                    val g = arr.getJSONObject(i)
                    Group(
                        id = g.getString("id"), name = g.getString("name"), password = g.getString("password"),
                        gateway = g.getString("gateway"), prefix = g.getInt("prefix"),
                        dhcpStart = g.getString("dhcpStart"), dhcpEnd = g.getString("dhcpEnd"),
                        leaseHours = g.optInt("leaseHours", 12), internet = g.optBoolean("internet", true),
                        devicesSeeEachOther = g.optBoolean("devicesSeeEachOther", true),
                        dns1 = g.optString("dns1", "1.1.1.1"), dns2 = g.optString("dns2", ""),
                        tailscale = g.optBoolean("tailscale", false),
                        canReach = g.optJSONArray("canReach")?.let { r -> (0 until r.length()).map { r.getString(it) } } ?: emptyList(),
                        exitNodeIp = g.optString("exitNodeIp", ""), exitNodeName = g.optString("exitNodeName", ""),
                        shareSubnet = g.optBoolean("shareSubnet", false),
                        enabled = g.optBoolean("enabled", true),
                    )
                }
            } ?: def.groups
            val leases = o.optJSONArray("staticLeases")?.let { arr ->
                (0 until arr.length()).map { i ->
                    val l = arr.getJSONObject(i)
                    StaticLease(l.getString("mac"), l.getString("groupId"), l.getString("ip"), l.optString("label", ""))
                }
            } ?: emptyList()
            val profiles = o.optJSONArray("profiles")?.let { arr ->
                (0 until arr.length()).map { profileFromJson(arr.getJSONObject(it)) }
            } ?: emptyList()
            val usbLinks = o.optJSONArray("usbLinks")?.let { arr ->
                (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.let { runCatching { usbLinkFromJson(it) }.getOrNull() } }
            } ?: emptyList()
            val blocked = o.optJSONArray("blockedMacs")?.let { arr -> (0 until arr.length()).map { arr.getString(it) } } ?: emptyList()
            return HotspotConfig(
                ssid = o.optString("ssid", def.ssid),
                channel = o.optInt("channel", def.channel),
                hidden = o.optBoolean("hidden", false),
                maxClients = o.optInt("maxClients", def.maxClients),
                bssid = o.optString("bssid", def.bssid),
                iface = o.optString("iface", def.iface),
                wifiMode = runCatching { WifiMode.valueOf(o.optString("wifiMode", "KEEP")) }.getOrDefault(WifiMode.KEEP),
                strictIsolation = o.optBoolean("strictIsolation", true),
                groups = groups,
                staticLeases = leases,
                blockedMacs = blocked,
                band5 = o.optBoolean("band5", false),
                channel5 = o.optInt("channel5", 0),
                txPower = o.optInt("txPower", 0),
                bandwidth40 = o.optBoolean("bandwidth40", false),
                keepWidth24 = o.optBoolean("keepWidth24", false),
                macMode = macMode(o.optString("macMode")),
                engineMode = engineMode(o.optString("engineMode")),
                profiles = profiles,
                activeProfile = o.optString("activeProfile", ""),
                usbLinks = usbLinks,
                acl = when (val a = o.opt("acl")) {
                    null, JSONObject.NULL -> null
                    is JSONObject -> aclFromJson(a)
                    else -> throw IllegalArgumentException("acl must be an object")
                },
                addressing = (o.opt("addressing") as? JSONObject)?.let { runCatching { addressingFromJson(it) }.getOrNull() },
            )
        }
    }
}
