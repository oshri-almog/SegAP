package com.oshri.multihotspot.rc32

import com.oshri.multihotspot.engine.UsbLinkStatus
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.model.active
import org.json.JSONObject

/**
 * A small board that runs SegAP itself (SegAP on Linux: Raspberry Pi, MangoPi) on the phone's USB port. It is a USB link
 * like an RC32's: a network interface and a serial console with the same commands, in one of the two directions (its
 * port is LAN: the board is the router; WAN: the phone is). What differs is here and in [LinuxBoards]: it has no HaLow,
 * no firmware from SegAP and no HTTP API with a login SegAP keeps (its status comes over the console, its settings are on
 * its own page); it goes back to its old role by itself when the new link isn't used; and its console could be somebody
 * else's, so nothing is typed after an answer that isn't SegAP's (the engine has the last word: mh_engine.sh, usb_linux).
 *
 * Plain functions, so they can be tested without Android. The routers do the same (segapd, usb/linuxboard.go).
 */
object LinuxBoard {

    /** sys.kind in its status. */
    const val KIND = "linux"

    /** The generic USB id of Linux gadgets: only with [MANUFACTURER] is it a SegAP board. */
    const val VENDOR = 0x1D6B
    const val PRODUCT = 0x0104
    const val MANUFACTURER = "SegAP"
    /** The first test boards' repair link: the same maker, but a login prompt on its console. Left alone. */
    const val RESCUE_LINK = "Board rescue link"

    /** Its own web page: HTTPS, with a certificate the board made itself. */
    const val PAGE_PORT = 8443

    /** A board whose new role the phone doesn't use goes back to the old one after this. */
    const val BACK_AFTER_MS = 90_000L

    /** What Android's USB host says of a device: is it a SegAP board? */
    fun isBoard(vendor: Int, product: Int, manufacturer: String?, name: String?): Boolean =
        vendor == VENDOR && product == PRODUCT && manufacturer == MANUFACTURER && name != RESCUE_LINK

    /** The port's role that [link] needs. */
    fun roleFor(link: UsbLink): String = if (link.isPhoneRouter) "wan" else "lan"

    /** A role in the words of the board's own page. */
    fun roleWord(role: String): String = when (role) {
        "lan" -> "LAN"
        "wan" -> "WAN"
        "off" -> "Off"
        else -> role.ifBlank { "unknown" }
    }

    /** A message made for RC32s (Validation, the console) in a board's words. */
    fun words(text: String): String =
        text.replace("an RC32", "a board").replace("RC32 boards", "boards").replace("RC32s", "boards").replace("RC32", "board")

    // ------------------------------------------------------------------ its console

    /** The answer to "status"; fails with what the user should know. Anything else than SegAP's answer is a failure. */
    fun status(r: ConsoleReply): Result<Rc32Status> {
        r.failure?.let { return Result.failure(IllegalStateException(words(it))) }
        val st = r.json?.let { Rc32Status.parse(it) }
        return when {
            st != null && st.kind == KIND -> Result.success(st)
            r.loginPrompt -> Result.failure(IllegalStateException("The board's USB console shows a login prompt: SegAP on the board doesn't answer there"))
            else -> Result.failure(IllegalStateException("The board on USB didn't answer like a SegAP board"))
        }
    }

    const val LOCKED = "The board doesn't let this phone switch between LAN and WAN. That is set on the board's own page (USB)."

    /** Why the board won't be told a role: its owner switched that off. */
    fun refusal(st: Rc32Status): String? = LOCKED.takeIf { st.usb.hostMaySwitch == false }

    /**
     * How a change went: [error] = nothing changed; [reconnects]: the board goes off the cable and comes back;
     * [warning]: it was saved, but the board says something is wrong. [lanIp]: the address its LAN was given with it.
     */
    data class Change(val error: String? = null, val reconnects: Boolean = false, val warning: String? = null, val lanIp: String? = null)

    /** The answer to a "config set": "OK saved, rebooting", "OK saved, applied" or "OK saved. <warning>". */
    fun change(r: ConsoleReply, lanIp: String? = null): Change = when {
        r.ok -> Change(
            reconnects = "rebooting" in r.result!!,
            warning = r.result.substringAfter("OK saved.", "").trim().ifEmpty { null }, lanIp = lanIp,
        )
        r.error != null -> Change(error = "The board refused: ${r.error}")
        r.failure != null -> Change(error = words(r.failure))
        else -> Change(error = "The board didn't confirm the change (no answer on its USB console)")
    }

    /**
     * Puts the board into the role [link] needs, over its [console] (one line, its answer): WAN with the link's static
     * address, or LAN. A board whose LAN would overlap one of [taken] (the phone's networks) gets the free one of
     * [freeOctet] (that isn't its present one, which it is given) in the same step: that link couldn't come up, and the
     * board would go back before anybody could move it. usb.wan_admin is never sent: the board always has a setting of
     * its own.
     */
    suspend fun setRole(
        link: UsbLink, console: suspend (String) -> ConsoleReply, taken: List<Pair<Long, Int>>, freeOctet: (Pair<Long, Int>?) -> Int?,
    ): Change {
        val st = status(console("status")).getOrElse { return Change(error = it.message) }
        refusal(st)?.let { return Change(error = it) }
        val c = if (link.isPhoneRouter) change(console(UsbOps.modeCommand(link, UsbLinkMode.PHONE_ROUTER, sendWanAdmin = false)))
            else setLan(link, st, console, taken, freeOctet)
        if (c.error != null || c.reconnects || c.warning != null || inForce(st, link)) return c
        // The board has these settings already, and its port doesn't work with them: nothing changed.
        val now = if (st.usbMode != roleFor(link)) "stays ${roleWord(st.usbMode)}" else "doesn't have this link's addresses"
        return Change(error = "The board saved it, but its USB port $now." + boardSays(st))
    }

    private suspend fun setLan(
        link: UsbLink, st: Rc32Status, console: suspend (String) -> ConsoleReply, taken: List<Pair<Long, Int>>, freeOctet: (Pair<Long, Int>?) -> Int?,
    ): Change {
        val usb = console("config").json?.optJSONObject("usb")
        val lan = usb?.optJSONObject("lan") ?: return Change(error = "The board didn't send its settings over USB")
        val net = Ipv4.parse(lan.optString("ip", ""))?.let { it to (maskPrefix(lan.optString("mask", "")) ?: 24) }
        // Set to LAN, but working as Off: something on the board has that network. Only another one helps.
        val dead = usb.optString("mode", "") == "lan" && st.usbMode != "lan"
        if (!dead && (net == null || taken.none { (a, p) -> Ipv4.overlaps(net.first, net.second, a, p) })) {
            return change(console(UsbOps.modeCommand(link, UsbLinkMode.RC32_ROUTER, sendWanAdmin = false)))
        }
        val k = freeOctet(net) ?: return Change(error = NO_FREE_SUBNET)
        val o = JSONObject().put("usb", UsbOps.lanSubnet(k).put("mode", "lan"))
        return change(console("config set $o"), lanIp = "192.168.$k.1")
    }

    /** What the board wants its owner to know, after another sentence; "" without. */
    private fun boardSays(st: Rc32Status): String = st.usb.notice.takeIf { it.isNotBlank() }?.let { " The board says: $it" } ?: ""

    /** Moves the board's LAN to 192.168.[k].0/24. */
    suspend fun moveSubnet(k: Int, console: suspend (String) -> ConsoleReply): Change {
        val st = status(console("status")).getOrElse { return Change(error = it.message) }
        refusal(st)?.let { return Change(error = it) }
        return change(console(UsbOps.moveSubnetCommand(k)), lanIp = "192.168.$k.1")
    }

    const val NO_FREE_SUBNET = "No free subnet in 192.168.170-249.x"

    /**
     * The networks link [linkId]'s board must not serve on USB: the switched-on ones of [c], what other links have, and
     * the phone's own ([live], without the board's interface). As the engine finds a conflict (usb_conflict).
     */
    fun takenNets(c: HotspotConfig, usb: UsbStatus?, live: List<Pair<Long, Int>>, linkId: String?): List<Pair<Long, Int>> = buildList {
        val on = c.active()
        on.groups.forEach { g -> Ipv4.parse(g.gateway)?.let { add(it to g.prefix.coerceIn(0, 32)) } }
        on.usbLinks.forEach { l ->
            if (l.isPhoneRouter && l.id != linkId) Ipv4.parse(l.gateway)?.let { add(it to l.prefix.coerceIn(0, 32)) }
            l.remoteSubnets.mapNotNull { Ipv4.parseCidr(it) }.forEach { add(it) }
            if (l.id != linkId) usb?.link(l.id)?.let { s -> Ipv4.parse(s.ip ?: "")?.let { add(it to (s.prefix ?: 24).coerceIn(0, 32)) } }
        }
        addAll(live)
    }

    // ------------------------------------------------------------------ its role and the link

    /** The board's port is as [link] needs it: LAN, or WAN with the link's addresses. */
    fun inForce(st: Rc32Status, link: UsbLink): Boolean = st.usbMode == roleFor(link) && (!link.isPhoneRouter ||
        (st.usb.ip == link.peerIp && (st.usb.gw.isBlank() || st.usb.gw == link.gateway) && (maskPrefix(st.usb.mask) ?: link.prefix) == link.prefix))

    /** As [inForce], or WAN without an address: so it is for a moment after every change. */
    fun matches(st: Rc32Status, link: UsbLink): Boolean =
        inForce(st, link) || (link.isPhoneRouter && st.usbMode == "wan" && st.usb.ip.isBlank())

    /**
     * The board of the new [link] has to be told its role; [st]: what it said last, if anything. In WAN always, unless its
     * owner doesn't let the phone: it doesn't say which DNS servers it has, and one that waits for an address by DHCP would
     * get none here.
     */
    fun needsRole(st: Rc32Status?, link: UsbLink): Boolean =
        st == null || !inForce(st, link) || (link.isPhoneRouter && refusal(st) == null)

    /**
     * What it says of its role counts: while it makes its port anew it says Off, without the address it has in Off. (WAN
     * may be without an address for longer.)
     */
    fun settled(st: Rc32Status): Boolean = st.usbMode == "wan" || (st.usb.ip.isNotBlank() && st.usb.ip != "0.0.0.0")

    /** The board of a link answers on it ([s]): the change of its role worked, and the board keeps it. */
    fun linkReady(s: UsbLinkStatus?): Boolean = s?.up == true && s.peer != null && s.reason?.startsWith("no_peer") != true

    /**
     * A change of role the board confirmed at [at] (elapsed ms), until its link is up: the link was [was] and is [now];
     * [lanIp]: the LAN address it was given, if any.
     */
    data class RoleChange(val was: UsbLink, val now: UsbLink, val at: Long, val lanIp: String? = null)

    enum class Outcome { WAITING, KEPT, WENT_BACK }

    /** The board needs a moment to reconnect; what it says of its role in between means nothing. */
    private const val SETTLE_MS = 20_000L

    /** What became of [c], from the board's status [st] as of [statusAt] (elapsed ms) and its link's state now ([ready]). */
    fun outcome(c: RoleChange, st: Rc32Status, statusAt: Long, ready: Boolean): Outcome {
        val asTold = matches(st, c.now) && (c.lanIp == null || st.usb.ip == c.lanIp)
        return when {
            asTold -> if (ready) Outcome.KEPT else Outcome.WAITING
            statusAt - c.at < SETTLE_MS || !settled(st) -> Outcome.WAITING
            else -> Outcome.WENT_BACK
        }
    }

    /**
     * [link] after its board went back: its direction and addresses are again those the board has ([RoleChange.was]);
     * unchanged when the board isn't in that role either (it was Off, or its owner chose another one).
     */
    fun afterReturn(link: UsbLink, c: RoleChange, st: Rc32Status): UsbLink {
        if (!matches(st, c.was)) return link
        val w = c.was
        return link.copy(mode = w.mode, gateway = w.gateway, prefix = w.prefix, peerIp = w.peerIp, dns1 = w.dns1, dns2 = w.dns2)
    }

    /** Why the user sees the old role or address again after [c]. The board says it best: it also goes back when the change fails. */
    fun returnText(st: Rc32Status, c: RoleChange): String {
        val to = when {
            st.usbMode != roleFor(c.now) -> roleWord(st.usbMode)
            c.now.isPhoneRouter -> "its old addresses"
            else -> "its old subnet"
        }
        return "The board went back to $to by itself" +
            (boardSays(st).takeIf { it.isNotEmpty() }?.let { ".$it" } ?: ": the new link didn't come up in 90 seconds.")
    }

    // ------------------------------------------------------------------ its page's certificate

    enum class CertTrust { YES, FIRST, CHANGED, NO }

    /**
     * Whether the web view goes on to [url] although Android doesn't know the issuer of its certificate: only on the page
     * of the board at [peer] ([onPage]) and only with the certificate SegAP saw there first ([known], by its SHA-256
     * [sha]). FIRST: none yet, remember this one; CHANGED: ask the user.
     */
    fun certTrust(onPage: Boolean, sha: String?, known: String?): CertTrust = when {
        !onPage || sha.isNullOrEmpty() -> CertTrust.NO
        known == null -> CertTrust.FIRST
        known == sha -> CertTrust.YES
        else -> CertTrust.CHANGED
    }
}
