package com.oshri.multihotspot.ui

import com.oshri.multihotspot.engine.UsbDevice
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.rc32.LinuxBoard
import com.oshri.multihotspot.rc32.LinuxBoardState
import com.oshri.multihotspot.rc32.Rc32Status
import java.net.URI

/*
 * What the USB screens say of a board that runs SegAP itself (LinuxBoard): plain functions, as in UsbText.kt. LAN and
 * WAN are the words on the board's own page.
 */

/** The button that opens the board's own page. */
const val OPEN_BOARD_PAGE = "Open the board's page"

/** The two choices, from the phone's side. */
const val BOARD_LAN = "LAN: the board is the router, and the hotspot can use its internet"
const val BOARD_WAN = "WAN: this phone gives the board internet"

/** Which internet the board gives in LAN, for somebody who expects it on the phone. */
const val BOARD_LAN_INTERNET = "For LAN: the hotspot uses the board's internet when \"Use as internet source for the hotspot\" is on (Edit). " +
    "The phone's own apps keep the phone's connection."

/** What happens when the role changes. */
const val BOARD_RECONNECTS = "The board reconnects (a few seconds). If the link doesn't come up in 90 seconds, the board goes back by itself."

/** [UsbAction] on such a board's button. */
fun linuxActionLabel(a: UsbAction): String = when (a) {
    UsbAction.SET_UP -> "Set the board to WAN"
    UsbAction.SWITCH_TO_LAN -> "Set the board to LAN"
    UsbAction.MOVE_SUBNET -> "Move the board to another subnet"
    UsbAction.TURN_ON_USB -> UsbAction.TURN_ON_USB.label
}

/**
 * The state line of [link]'s card, as [usbLinkLine]: in the board's words, and it says when the board's port has another
 * role than the link needs. No button changes a board whose owner doesn't allow it.
 */
fun linuxLinkLine(link: UsbLink, usb: UsbStatus?, switching: String?, board: LinuxBoardState?): UsbLinkLine {
    val s = usb?.link(link.id)
    val dev = usb?.device(link.serial)
    val st = board?.now(dev)
    val locked = st?.usb?.hostMaySwitch == false
    fun said(l: UsbLinkLine) = l.copy(text = LinuxBoard.words(l.text), action = l.action.takeUnless { locked })
    if (switching != null || !link.enabled || usb == null) return said(usbLinkLine(link, usb, switching))
    if (dev != null && dev.iface == null) {
        return UsbLinkLine("No network connection to the board: this phone's Android has no driver for it (cdc_ncm)", problem = true)
    }
    val want = LinuxBoard.roleFor(link)
    val fix = if (link.isPhoneRouter) UsbAction.SET_UP else UsbAction.SWITCH_TO_LAN
    if (st != null && LinuxBoard.settled(st) && st.usbMode != want && s?.state != "error" && !(s?.up == true && s.reason == null)) {
        return said(UsbLinkLine(
            "The board's USB port is set to ${LinuxBoard.roleWord(st.usbMode)}, this link needs ${LinuxBoard.roleWord(want)}", problem = true, action = fix,
        ))
    }
    // (Also when the link is up: it is, with only the phone's address changed, and the board has no internet.)
    if (st != null && st.usbMode == want && !LinuxBoard.matches(st, link) && s?.state != "error") {
        return said(UsbLinkLine("The board has other addresses than this link", problem = true, action = fix))
    }
    // In the right role by its own word, with an address: telling it again would change nothing.
    val fits = st != null && LinuxBoard.inForce(st, link) && LinuxBoard.settled(st)
    return said(when (s?.reason) {
        "no_peer_wrong_mode" -> when {
            fits -> UsbLinkLine("The board is in WAN but doesn't answer. Unplug it and plug it in again.", problem = true)
            st?.usbMode == want -> UsbLinkLine("The board is in WAN, but without this link's address", problem = true, action = fix)
            else -> UsbLinkLine("The board doesn't answer - its USB port isn't set to WAN, or it has another address", problem = true, action = fix)
        }
        "no_lease_wrong_mode" ->
            if (fits) UsbLinkLine("The board is in LAN but gives this phone no address. Unplug it and plug it in again.", problem = true)
            else UsbLinkLine("No address from the board - its USB port isn't set to LAN", problem = true, action = fix)
        else -> usbLinkLine(link, usb, null)
    })
}

/** "The board gives internet": what it says of the internet it gives over the cable; null in Off and WAN. */
fun boardInternet(st: Rc32Status): String? = when {
    st.usbMode != "lan" -> null
    st.usb.internet == "on" -> "gives internet"
    st.usb.internet == "stopped" -> "gives no internet: SegAP is stopped on the board"
    st.usb.internet == "off" -> "gives no internet: switched off on the board"
    else -> "gives no internet: the board has none now"
}

/** What a board says of itself, in one line: name, model, version, role, address, internet, and its notice. */
fun boardLine(st: Rc32Status): String = listOfNotNull(
    st.hostname, st.board, "SegAP ${st.fw}", "USB port: ${LinuxBoard.roleWord(st.usbMode)}", boardAddress(st), boardInternet(st), st.usb.notice,
).filter { it.isNotBlank() }.joinToString(" · ")

/** What to say of plugged-in board [d] while it has said nothing of itself, and whether that is a problem. */
fun boardSilence(d: UsbDevice, board: LinuxBoardState?): Pair<String, Boolean> = when {
    board?.error != null -> board.error to true
    d.tty == null -> "SegAP can't find the board's USB console: this phone's Android may have no driver for it (cdc_acm)" to true
    else -> "Asking the board..." to false
}

/** The board said something since it was plugged in, but doesn't answer any more: why, and that the rest is old. Else null. */
fun boardStale(d: UsbDevice?, board: LinuxBoardState?): String? =
    board?.takeIf { it.now(d) != null }?.error?.let { "${it.trimEnd('.')}. What is shown of the board is its last answer." }

/** The board's address on the cable, if it has one. */
fun boardAddress(st: Rc32Status): String? = st.usb.ip.takeIf { it.isNotBlank() && it != "0.0.0.0" }

/**
 * Why the board's page can't be opened now, or null if it can: its link has to be up, and the board may have switched
 * management over USB off.
 */
fun boardPageProblem(link: UsbLink, usb: UsbStatus?, st: Rc32Status?): String? = when {
    !usbLinkManageable(link, usb) -> "The board's page opens while the link is up."
    st?.usb?.wanAdmin == false -> "The board doesn't open its page over USB. That is set on its page (USB): open it over another of the board's networks."
    else -> null
}

/**
 * Whether [url] may open inside SegAP's web view: HTTPS to the board's address [peer] on its page's port, nothing else.
 * Other links open in the browser.
 */
fun boardWebAllowed(url: String, peer: String): Boolean {
    val u = runCatching { URI(url) }.getOrNull() ?: return false
    return u.scheme.equals("https", ignoreCase = true) && u.rawUserInfo == null && u.host == peer && u.port == LinuxBoard.PAGE_PORT
}
