package com.oshri.multihotspot.data

import com.oshri.multihotspot.engine.EngineMode
import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.HotspotProfile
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
            fromJson(JSONObject(file.readText()))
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
            )
        }
    }
}
