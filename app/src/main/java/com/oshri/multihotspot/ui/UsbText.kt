package com.oshri.multihotspot.ui

import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.rc32.MgmtState
import com.oshri.multihotspot.rc32.Rc32Mgmt
import com.oshri.multihotspot.rc32.Rc32Prepare
import com.oshri.multihotspot.rc32.UnitMgmt
import com.oshri.multihotspot.rc32.RemoteDevice
import com.oshri.multihotspot.rc32.UsbOps
import org.json.JSONObject
import java.net.URI
import java.net.URLEncoder

/*
 * What the USB screens say, as plain functions of the config and the engine's status (no Compose), so the wording
 * and the decisions behind it can be tested on the JVM.
 */

/** A fix the app can run for a USB link, as its button says it. */
enum class UsbAction(val label: String) {
    /** The RC32 doesn't answer on a phone-is-the-router link: write the uplink mode and its address into it. */
    SET_UP("Set up the RC32"),
    /** No DHCP lease on an RC32-is-the-router link: the RC32 isn't running its USB LAN. */
    SWITCH_TO_LAN("Switch the RC32 to LAN mode"),
    /** The RC32's USB LAN uses a subnet the phone already has. */
    MOVE_SUBNET("Move the RC32 to another subnet"),
    /** The board is plugged in with USB networking off (USB id 1001). */
    TURN_ON_USB("Turn on its USB networking"),
}

/** The state line of a USB link's card: what is happening, whether it is a problem, and the fix if there is one. */
data class UsbLinkLine(val text: String, val problem: Boolean = false, val action: UsbAction? = null)

/**
 * The state line of [link]'s card from the engine's [usb] status. [switching]: an operation on its RC32 in progress
 * (shown instead of everything else: the link goes down and up while the RC32 restarts). [safeMode]: the board is
 * plugged in for flashing or in safe mode (from its console).
 */
fun usbLinkLine(link: UsbLink, usb: UsbStatus?, switching: String?, safeMode: Boolean = false): UsbLinkLine {
    if (switching != null) return UsbLinkLine(switching)
    if (!link.enabled) return UsbLinkLine("Switched off")
    if (usb == null) return UsbLinkLine("Checking...")
    val dev = usb.device(link.serial)
    // Plugged in, but without USB networking: there is no link to set up until it is turned on again.
    if (dev != null && !dev.networking) {
        return if (safeMode) UsbLinkLine("Plugged in for flashing or in safe mode - no USB networking until it restarts normally", problem = true)
        else UsbLinkLine("Plugged in with its USB networking off", problem = true, action = UsbAction.TURN_ON_USB)
    }
    val s = usb.link(link.id) ?: return UsbLinkLine(if (usb.running) "Starting..." else "Not plugged in")
    val iface = s.iface
    val ip = s.ip
    val peer = s.peer
    return when (s.state) {
        "stopped" -> UsbLinkLine("Starting...")
        "absent" -> UsbLinkLine("Not plugged in")
        "starting" -> UsbLinkLine(if (link.isPhoneRouter) "Setting up..." else "Getting an address...")
        "noaddr" -> when (s.reason) {
            "no_lease_wrong_mode" ->
                UsbLinkLine("No address from the RC32 - it isn't running its USB LAN", problem = true, action = UsbAction.SWITCH_TO_LAN)
            // It had an address and lost it (the RC32 restarted, or refused to renew): udhcpc keeps asking.
            "no_lease" -> UsbLinkLine("Lost its address from the RC32 - asking again...")
            else -> UsbLinkLine("Getting an address...")
        }
        "up" -> when (s.reason) {
            "no_peer_yet" -> UsbLinkLine(listOfNotNull(iface, ip, "waiting for the RC32...").joinToString(" · "))
            "no_peer_wrong_mode" -> UsbLinkLine(
                "The RC32 doesn't answer - it isn't in uplink mode, or it has another address",
                problem = true, action = UsbAction.SET_UP,
            )
            else -> {
                val parts = listOfNotNull(iface, ip, peer?.let { "RC32 at $it" })
                // An internet source that has no internet right now: the hotspot uses the phone's own.
                val noInternet = !link.isPhoneRouter && link.internetSource && s.inetOk == false
                // The engine reports this one on an up link: the link works, but a network behind the RC32 that
                // clashes with one the phone uses is left unrouted.
                val remoteClash = s.reason == "remote_conflict"
                UsbLinkLine(
                    (parts.ifEmpty { listOf("Connected") } + listOfNotNull(
                        "no internet".takeIf { noInternet },
                        "a network behind the RC32 clashes with the phone's - not routed".takeIf { remoteClash },
                    )).joinToString(" · "),
                    problem = remoteClash,
                )
            }
        }
        "error" -> when (s.reason) {
            "subnet_conflict" -> if (link.isPhoneRouter) {
                UsbLinkLine("Its subnet clashes with one the phone already uses - pick another one (Edit)", problem = true)
            } else UsbLinkLine("The RC32's subnet clashes with one the phone already uses", problem = true, action = UsbAction.MOVE_SUBNET)
            "remote_conflict" -> UsbLinkLine("A network behind the RC32 clashes with one the phone already uses", problem = true)
            // No action button: busybox comes with Magisk, SegAP can't install it.
            "no_dhcp_client" -> UsbLinkLine("Needs Magisk's busybox (its DHCP client)", problem = true)
            // No reason: the engine refused the link's addresses (a phone link), or all 4 routing tables are taken.
            null -> UsbLinkLine("SegAP can't set up this link - check its settings (Edit)", problem = true)
            else -> UsbLinkLine("Problem: ${s.reason}", problem = true)
        }
        else -> UsbLinkLine(s.state)
    }
}

/**
 * The link's RC32 can be asked over its API now (Manage RC32): up, with an address for the board that answered on
 * the link (as the RC32 manager decides; a phone-is-the-router link waiting for its RC32 has none yet).
 */
fun usbLinkManageable(link: UsbLink, usb: UsbStatus?): Boolean {
    val s = usb?.link(link.id) ?: return false
    return link.enabled && s.up && s.peer != null && s.reason?.startsWith("no_peer") != true
}

/** "The RC32 is in LAN mode" for a USB mode the RC32 reports ("lan", "wan", "off"). */
fun rc32ModeText(mode: String): String = when (mode) {
    "lan" -> "The RC32 is in LAN mode (it is the router)"
    "wan" -> "The RC32 is in uplink mode (the phone is its router)"
    "off" -> "The RC32's USB networking is off"
    else -> "The RC32's USB mode is \"$mode\""
}

/** The RC32's USB mode that matches [link]'s direction. */
fun rc32ModeFor(link: UsbLink): String = if (link.isPhoneRouter) "wan" else "lan"

/** The second line of a device on the HaLow side: "192.168.150.23 · halow · on halow-router-ddc4". */
fun remoteDeviceLine(d: RemoteDevice): String =
    listOfNotNull(d.ip ?: "no address", d.iface.takeIf { it.isNotBlank() }, d.unit.takeIf { it.isNotBlank() }?.let { "on $it" })
        .joinToString(" · ")

/**
 * Whether a page of the RC32's web UI may open inside SegAP's web view: plain http to the RC32's address [peer] on
 * port 80, nothing else. Its pages link to device names (<host>.lan) that any HaLow or Wi-Fi client can choose, and
 * to outside sites: those open in the browser, without the RC32's login.
 */
fun rc32WebAllowed(url: String, peer: String): Boolean {
    val u = runCatching { URI(url) }.getOrNull() ?: return false
    return u.scheme.equals("http", ignoreCase = true) && u.rawUserInfo == null && u.host == peer && (u.port == -1 || u.port == 80)
}

/**
 * Subnets in [subnets] (CIDRs) that overlap a network the phone is on: [phoneNets] are (interface, address, prefix),
 * e.g. the Wi-Fi it is connected to. Interfaces in [ignore] (the RC32 links themselves, the hotspot) don't count.
 * Returns "192.168.1.0/24 overlaps wlan0" lines: such a network behind an RC32 would hide the phone's own.
 */
fun phoneOverlaps(subnets: List<String>, phoneNets: List<Triple<String, Long, Int>>, ignore: Set<String>): List<String> =
    subnets.mapNotNull { s ->
        val (ip, p) = Ipv4.parseCidr(s) ?: return@mapNotNull null
        val hit = phoneNets.firstOrNull { (name, a, ap) ->
            name !in ignore && !name.startsWith("sg") && Ipv4.overlaps(ip, p, a, ap)
        } ?: return@mapNotNull null
        "${s.trim()} overlaps the phone's network on ${hit.first}"
    }

/**
 * The settings Manage RC32 edits, as in the RC32's /api/config. The USB mode is deliberately not here: it changes
 * only together with the link (the link editor's direction), or the two ends would no longer match.
 *
 * [masked]: the board masks its secrets (HaLowRouter 1.9, caps.mgmt.mask): its passwords read "" with
 * [halowPassSet]/[apPassSet] saying whether one is set, an empty password field means "keep it", and an open network
 * is its own flag ([halowOpen], [apOpen]: halow.open, wifi.ap_open) instead of an empty password.
 */
data class Rc32Settings(
    val hostname: String = "",
    /** off, ap, sta, mesh_gw or mesh_point. */
    val halowMode: String = "off",
    val halowSsid: String = "",
    val halowPass: String = "",
    val region: String = "",
    /** off, ap, sta or apsta. */
    val wifiMode: String = "off",
    val apSsid: String = "",
    val apPass: String = "",
    val masked: Boolean = false,
    val halowPassSet: Boolean = false,
    val apPassSet: Boolean = false,
    val halowOpen: Boolean = false,
    val apOpen: Boolean = false,
) {
    /**
     * The partial config to POST: only the keys that differ from [old] (the board merges it onto its running
     * config), plus [adminPass] when not empty. Never anything under "usb". Masked: a password only when one was
     * typed, the open flags when they changed (an open network never sends a password).
     */
    fun changesFrom(old: Rc32Settings, adminPass: String): JSONObject {
        val o = JSONObject()
        fun put(section: String, key: String, value: Any) {
            (o.optJSONObject(section) ?: JSONObject().also { o.put(section, it) }).put(key, value)
        }
        if (hostname != old.hostname) put("sys", "hostname", hostname)
        if (adminPass.isNotEmpty()) put("sys", "admin_pass", adminPass)
        if (halowMode != old.halowMode) put("halow", "mode", halowMode)
        if (halowSsid != old.halowSsid) put("halow", "ssid", halowSsid)
        if (region != old.region) put("halow", "region", region)
        if (wifiMode != old.wifiMode) put("wifi", "mode", wifiMode)
        if (apSsid != old.apSsid) put("wifi", "ap_ssid", apSsid)
        if (masked) {
            if (halowOpen != old.halowOpen) put("halow", "open", halowOpen)
            if (!halowOpen && halowPass.isNotEmpty()) put("halow", "pass", halowPass)
            if (apOpen != old.apOpen) put("wifi", "ap_open", apOpen)
            if (!apOpen && apPass.isNotEmpty()) put("wifi", "ap_pass", apPass)
        } else {
            if (halowPass != old.halowPass) put("halow", "pass", halowPass)
            if (apPass != old.apPass) put("wifi", "ap_pass", apPass)
        }
        return o
    }

    /** Problems the RC32 would refuse anyway, said before it restarts for nothing (empty = fine). */
    fun problems(adminPass: String, adminConfirm: String): List<String> = buildList {
        if (!hostname.matches(Regex("^[A-Za-z0-9-]{1,31}$"))) add("Name: 1-31 letters, digits or '-'")
        if (halowMode != "off" && halowSsid.isEmpty()) add("HaLow: the network name (SSID) is empty")
        val ap = wifiMode == "ap" || wifiMode == "apsta"
        if (ap && apSsid.isEmpty()) add("2.4 GHz Wi-Fi: the network name (SSID) is empty")
        if (masked) {
            if (halowMode != "off" && !halowOpen) {
                if (halowPass.isNotEmpty() && halowPass.length !in 8..63) add("HaLow password: 8-63 characters")
                if (halowPass.isEmpty() && !halowPassSet) add("HaLow password: type one, or make it an open network")
            }
            if (ap && !apOpen) {
                if (apPass.isNotEmpty() && apPass.length !in 8..63) add("2.4 GHz Wi-Fi password: 8-63 characters")
                if (apPass.isEmpty() && !apPassSet) add("2.4 GHz Wi-Fi password: type one, or make it an open network")
            }
        } else {
            if (halowMode != "off" && halowPass.isNotEmpty() && halowPass.length < 8) add("HaLow password: at least 8 characters, or empty for an open network")
            if (ap && apPass.isNotEmpty() && apPass.length !in 8..63) add("2.4 GHz Wi-Fi password: 8-63 characters, or empty for an open network")
        }
        if (adminPass.isNotEmpty() || adminConfirm.isNotEmpty()) {
            UsbOps.adminPassProblem(adminPass)?.let { add("Admin password: ${it.replaceFirstChar { c -> c.lowercase() }}") }
            if (adminPass != adminConfirm) add("Admin password: the two entries differ")
        }
    }

    companion object {
        /**
         * The form's values from the RC32's GET /api/config (missing keys: empty). [masked]: the board said it masks
         * its secrets (caps.mgmt.mask); its *_set or open flags in the config say so too.
         */
        fun from(config: JSONObject, masked: Boolean = false): Rc32Settings {
            val sys = config.optJSONObject("sys") ?: JSONObject()
            val h = config.optJSONObject("halow") ?: JSONObject()
            val w = config.optJSONObject("wifi") ?: JSONObject()
            val m = masked || h.has("pass_set") || w.has("ap_pass_set") || h.has("open") || w.has("ap_open")
            return Rc32Settings(
                hostname = sys.optString("hostname", ""),
                halowMode = h.optString("mode", "off"),
                halowSsid = h.optString("ssid", ""),
                // Masked: the board sends "" anyway; the field stays empty (= keep it).
                halowPass = if (m) "" else h.optString("pass", ""),
                region = h.optString("region", ""),
                wifiMode = w.optString("mode", "off"),
                apSsid = w.optString("ap_ssid", ""),
                apPass = if (m) "" else w.optString("ap_pass", ""),
                masked = m,
                halowPassSet = h.optBoolean("pass_set"),
                apPassSet = w.optBoolean("ap_pass_set"),
                halowOpen = h.optBoolean("open"),
                apOpen = w.optBoolean("ap_open"),
            )
        }
    }
}

/** What turning a managed HaLow network on ([on]) or off does, for its confirmation. */
fun managedHalowIntro(on: Boolean): String = if (on) {
    "SegAP turns off NAT on the RC32's HaLow network over USB (the RC32 restarts, about 15 s) and routes that network " +
        "through this phone. The management server can then reach the units on it, and their devices use the phone's " +
        "internet connection."
} else {
    "SegAP turns NAT back on on the RC32's HaLow network over USB (the RC32 restarts, about 15 s). The management " +
        "server can no longer reach the units on it through this phone."
}

/** The board's signed management, for Manage RC32's status. */
fun rc32MgmtText(m: Rc32Mgmt): String = when (m.paired) {
    true -> "paired with a management server" + (m.kid?.let { " (key $it)" } ?: "")
    false -> "not paired yet (pairing is done from the management server)"
    null -> "signed management"
}

/** A unit's signed management, for the network map and Manage RC32's list of units. */
fun unitMgmtText(m: UnitMgmt): String = when (m.state) {
    MgmtState.PAIRED -> "paired with a management server"
    MgmtState.CAPABLE -> "can be paired (HaLowRouter 1.9) - pairing is done from the management server"
    MgmtState.NONE -> "no signed management (firmware before HaLowRouter 1.9)"
}

/** The short form, next to a unit's name. */
fun unitMgmtTag(m: UnitMgmt): String? = when (m.state) {
    MgmtState.PAIRED -> "paired"
    MgmtState.CAPABLE -> "not paired"
    MgmtState.NONE -> null
}

/** A USB link card's tag: how many units of its HaLow network are paired, and can be (null: none has signed management). */
fun usbUnitsMgmtTag(units: List<UnitMgmt?>): String? {
    val paired = units.count { it?.state == MgmtState.PAIRED }
    val open = units.count { it?.state == MgmtState.CAPABLE }
    if (paired + open == 0) return null
    return "Units: " + listOfNotNull(paired.takeIf { it > 0 }?.let { "$it paired" }, open.takeIf { it > 0 }?.let { "$it not paired" }).joinToString(", ")
}

/** The button that opens a unit's page on the management server (SegAP holds no keys: the server manages units). */
const val MANAGE_ON_SERVER = "Manage on the server"

/**
 * The management server's page for the unit with factory MAC [fm], at [serverUrl] (the enrollment's address, which
 * also serves the server's web UI): its HaLow units list, searched for that factory MAC.
 */
fun serverUnitUrl(serverUrl: String, fm: String): String = "${serverUrl.trimEnd('/')}/nodes?q=" + URLEncoder.encode(fm, "UTF-8")

/** The supporting text of a masked password field ([set]: the board has one). */
fun maskedPassHint(set: Boolean): String = if (set) "Set - leave empty to keep it, or type a new one." else "Not set - type one (8-63 characters)."

/** What Prepare for management does, for its confirmation ([enrolled]: the phone is enrolled with a server). */
fun prepareIntro(enrolled: Boolean): String = buildString {
    append("SegAP sets these over the RC32's USB console (no login needed there):\n")
    append("• automatic firmware updates on\n")
    append("• a new random admin password (SegAP keeps it)\n")
    append("• a new random password for its rescue Wi-Fi (boards with Wi-Fi)\n\n")
    append("The RC32 restarts (about 15 s). Pairing it with the management server is done from the server.")
    if (enrolled) append(" SegAP sends the new passwords to the management server.")
}

/** Prepare for management's result, line by line: the new passwords are shown this once. */
fun prepareResultLines(o: Rc32Prepare.Outcome, enrolled: Boolean): List<String> = buildList {
    add(if (o.applied && o.reboot) "Done - the RC32 restarts (about 15 s)." else if (o.applied) "Done." else "Nothing needed changing.")
    o.login?.let { (u, p) -> add("Admin login: $u / $p (SegAP keeps it)") }
    o.apPass?.let { add("Rescue Wi-Fi password: $it") }
    if (o.apSkipped == "no_wifi") add("This board has no Wi-Fi: no rescue Wi-Fi to change.")
    if ("sys.auto_update" in o.keys) add("Automatic firmware updates: on")
    if (o.login != null || o.apPass != null) add("Note them down: SegAP shows them only now." + if (enrolled) " The management server gets them too." else "")
}

/** Uptime as "3 d 4 h", "2 h 5 min", "40 s". */
fun formatUptime(seconds: Long): String = when {
    seconds < 60 -> "$seconds s"
    seconds < 3600 -> "${seconds / 60} min"
    seconds < 86400 -> "${seconds / 3600} h ${(seconds % 3600) / 60} min"
    else -> "${seconds / 86400} d ${(seconds % 86400) / 3600} h"
}
