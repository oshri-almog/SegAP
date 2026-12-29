package com.oshri.multihotspot.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Router
import androidx.compose.material.icons.filled.Usb
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.engine.UsbDevice
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.rc32.LinuxBoard
import com.oshri.multihotspot.rc32.LinuxBoardState
import com.oshri.multihotspot.rc32.LinuxBoards
import kotlinx.coroutines.launch

/*
 * The Networks tab's cards of boards that run SegAP themselves (LinuxBoard), among the USB networks: one per link, and
 * one per board plugged in without a link. An RC32's cards are in UsbSection.kt.
 */

/** Runs the fix a card or the link's editor offers for [link]'s board. */
suspend fun runLinuxAction(link: UsbLink, action: UsbAction): String? = when (action) {
    UsbAction.MOVE_SUBNET -> HotspotController.moveRc32Subnet(link.id)
    else -> HotspotController.setUpRc32(link.id)
}

/**
 * [error] of an operation on link [id]'s board, if the screen doesn't show it by itself: most land in
 * HotspotController.usbErrors, but not one from before the board was asked (an older message may still be there).
 */
internal fun unshownError(id: String, error: String?): String? =
    error?.takeIf { HotspotController.usbErrors.value[id] != it }?.let { LinuxBoard.words(it) }

/** The board [d] stopped answering: what is shown of it is old. */
@Composable
internal fun StaleBoard(d: UsbDevice?, board: LinuxBoardState?) {
    val text = boardStale(d, board) ?: return
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.weight(1f))
        AskAgain(d)
    }
}

@Composable
internal fun AskAgain(d: UsbDevice?) {
    if (d != null) TextButton(onClick = { LinuxBoards.refresh(d.serial) }) { Text("Ask again") }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun LinuxLinkCard(v: UsbView, link: UsbLink, color: Color, onEdit: () -> Unit, onOpenPage: () -> Unit, onMessage: (String) -> Unit) {
    val scope = rememberCoroutineScope()
    val switching = v.switching[link.id]
    val board = v.boards[link.serial]
    val device = v.usb?.device(link.serial)
    val st = board?.now(device)
    val line = linuxLinkLine(link, v.usb, switching, board)
    val error = v.errors[link.id]
    val pageOpens = v.available && boardPageProblem(link, v.usb, st) == null
    val reach = link.canReach.mapNotNull { v.config.networkName(it) }
    val reachIn = v.config.groups.filter { link.id in it.canReach }.map { it.name } +
        v.config.usbLinks.filter { link.id in it.canReach }.map { it.name }
    val greyReason = if (v.available) null else HotspotController.USB_NEEDS_ROOT
    val dim = Modifier.unavailable(greyReason).alpha(if (link.enabled) 1f else 0.5f)

    Card(Modifier.fillMaxWidth().clickable(enabled = greyReason == null, onClick = onEdit)) {
        Row(Modifier.height(IntrinsicSize.Min)) {
            Box(Modifier.width(6.dp).fillMaxHeight().background(color, RoundedCornerShape(topStart = 12.dp, bottomStart = 12.dp)).then(dim))
            Column(Modifier.padding(14.dp).weight(1f)) {
                Row(dim, verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Default.Usb, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(link.name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    IconButton(onClick = onOpenPage, enabled = pageOpens, modifier = Modifier.size(40.dp)) {
                        Icon(Icons.Default.Router, contentDescription = "$OPEN_BOARD_PAGE: ${link.name}", modifier = Modifier.size(20.dp))
                    }
                    IconButton(onClick = onEdit, modifier = Modifier.size(40.dp)) {
                        Icon(Icons.Default.Edit, contentDescription = "Edit ${link.name}", modifier = Modifier.size(20.dp))
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        line.text,
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (line.problem) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = dim.weight(1f),
                    )
                    Switch(
                        checked = link.enabled,
                        enabled = v.available,
                        onCheckedChange = { on ->
                            onMessage(HotspotController.setUsbLinkEnabled(link.id, on)?.let { LinuxBoard.words(it) }
                                ?: ("${link.name} switched ${if (on) "on" else "off"}" + if (v.hotspotRunning) " - the hotspot keeps running" else ""))
                        },
                        modifier = Modifier.semantics { contentDescription = "${link.name} on or off" },
                    )
                }
                if (switching != null) LinearProgressIndicator(Modifier.fillMaxWidth().padding(vertical = 4.dp))
                if (st != null && switching == null) Text(
                    boardLine(st), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = dim,
                )
                if (line.action != null && switching == null && v.available) {
                    OutlinedButton(
                        onClick = { scope.launch { unshownError(link.id, runLinuxAction(link, line.action))?.let(onMessage) } },
                        modifier = Modifier.padding(top = 2.dp),
                    ) { Text(linuxActionLabel(line.action)) }
                }
                val silence = device?.takeIf { st == null && switching == null }?.let { boardSilence(it, board) }
                if (silence?.second == true) Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(silence.first, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = dim.weight(1f))
                    AskAgain(device)
                }
                if (switching == null) StaleBoard(device, board)
                if (error != null) Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(LinuxBoard.words(error), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.weight(1f))
                    TextButton(onClick = { HotspotController.clearUsbError(link.id) }) { Text("Dismiss") }
                }
                FlowRow(dim.padding(top = 2.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Tag("SegAP board")
                    Tag(if (link.isPhoneRouter) "WAN: phone is the router" else "LAN: board is the router")
                    if (!link.enabled) Tag("Switched off")
                    if (link.isPhoneRouter) {
                        Tag(if (link.internet) "Internet" else "No internet")
                        if (link.tailscale) Tag("Tailscale")
                    } else if (link.internetSource) Tag("Internet source")
                    if (reach.isNotEmpty()) Tag("Can reach ${reach.joinToString(", ")}")
                    if (reachIn.isNotEmpty()) Tag("Reached from ${reachIn.joinToString(", ")}")
                }
            }
        }
    }
}

/** A board plugged in without a link: what it is, and adding it in one of the two roles. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun NewLinuxCard(v: UsbView, d: UsbDevice, onMessage: (String) -> Unit) {
    val board = v.boards[d.serial]
    val st = board?.now(d)
    // The owner of a locked board chose its role: it can only be added as it is.
    val locked = st?.usb?.hostMaySwitch == false

    fun add(mode: UsbLinkMode) = HotspotController.addUsbLink(d.serial, mode = mode).fold(
        onSuccess = { id ->
            val name = HotspotController.config.value.usbLink(id)?.name ?: "The board"
            onMessage("$name added" + if (mode == UsbLinkMode.PHONE_ROUTER) " - it gets internet from this phone" else " - it is the router of its link")
        },
        onFailure = { onMessage(LinuxBoard.words(it.message ?: "Couldn't add the board")) },
    )

    Card(Modifier.fillMaxWidth(), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.Usb, contentDescription = null)
                Spacer(Modifier.width(10.dp))
                Text(listOfNotNull("New SegAP board plugged in", st?.hostname?.takeIf { it.isNotBlank() }).joinToString(" · "), style = MaterialTheme.typography.titleSmall)
            }
            when {
                d.iface == null -> Text(
                    "This phone's Android has no driver for its network connection (cdc_ncm): it can't be used here.",
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error,
                )
                st != null -> Text(boardLine(st), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                else -> {
                    val (text, problem) = boardSilence(d, board)
                    Text(text, style = MaterialTheme.typography.bodySmall, color = if (problem) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant)
                    if (problem) AskAgain(d)
                }
            }
            StaleBoard(d, board)
            if (d.iface != null && st != null) {
                if (locked) Text(LinuxBoard.LOCKED, style = MaterialTheme.typography.bodySmall)
                else Text("$BOARD_LAN.\n$BOARD_WAN.\n$BOARD_LAN_INTERNET\n$BOARD_RECONNECTS", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (!locked || st.usbMode == "lan") FilledTonalButton(onClick = { add(UsbLinkMode.RC32_ROUTER) }) { Text("Add as LAN") }
                    if (!locked) FilledTonalButton(onClick = { add(UsbLinkMode.PHONE_ROUTER) }) { Text("Add as WAN") }
                }
            }
        }
    }
}
