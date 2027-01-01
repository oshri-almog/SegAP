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
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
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
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.rc32.LinuxBoardState
import com.oshri.multihotspot.rc32.RemoteDevice
import com.oshri.multihotspot.rc32.UnitMgmt
import kotlinx.coroutines.launch

/** What the Networks tab's USB part shows, read once from the controller's flows. */
class UsbView(
    val config: HotspotConfig,
    /** Root is there: USB links work (whatever engine the hotspot uses). */
    val available: Boolean,
    val usb: UsbStatus?,
    val switching: Map<String, String>,
    val errors: Map<String, String>,
    val probes: Map<String, HotspotController.UsbProbe>,
    val remote: List<RemoteDevice>,
    /** The hotspot is starting or stopping: a console operation waits for it (one root shell). */
    val hotspotBusy: String?,
    val hotspotRunning: Boolean,
    /** Each link's HaLowRouter units' signed management (from its RC32's /api/clients), by link id. */
    val units: Map<String, List<UnitMgmt?>> = emptyMap(),
    /** The boards that run SegAP themselves (LinuxBoards), by serial: which ones they are, and what they said last. */
    val linux: Set<String> = emptySet(),
    val boards: Map<String, LinuxBoardState> = emptyMap(),
)

/**
 * The Networks tab's "USB networks (RC32, SegAP boards)" part, after the Wi-Fi networks: a card per USB link, a card
 * per RC32 plugged in without a link, and a card per board plugged in with its USB networking off (once its console has
 * said what it is: another ESP32 board gets none). Boards that run SegAP themselves have cards of their own
 * (LinuxBoardSection.kt).
 */
fun LazyListScope.usbNetworksSection(
    v: UsbView,
    onEdit: (String) -> Unit,
    onManage: (String) -> Unit,
    onMessage: (String) -> Unit,
) {
    item(key = "usb:header") {
        Column {
            SectionHeader(
                "USB networks (RC32, SegAP boards)",
                help = "Plug an RC32 into the phone's USB port. The phone can be its router, or it can be yours.\n\n" +
                    "A Raspberry Pi or MangoPi that runs SegAP works the same way: plug its USB device port into the phone.",
            )
            if (!v.available) UnavailableNote(HotspotController.USB_NEEDS_ROOT, Modifier.padding(top = 6.dp))
        }
    }
    items(v.config.usbLinks, key = { "usb:link:" + it.id }) { l ->
        val idx = v.config.usbLinks.indexOf(l)
        if (l.serial in v.linux) LinuxLinkCard(v, l, usbLinkColor(idx), onEdit = { onEdit(l.id) }, onOpenPage = { onManage(l.id) }, onMessage = onMessage)
        else UsbLinkCard(v, l, usbLinkColor(idx), onEdit = { onEdit(l.id) }, onManage = { onManage(l.id) }, onMessage = onMessage)
    }
    if (!v.available) return
    val linked = v.config.usbLinks.map { it.serial }.toSet()
    val devices = v.usb?.devices ?: emptyList()
    // An RC32 with USB networking on that no link knows yet.
    items(devices.filter { it.networking && it.serial !in linked }, key = { "usb:new:" + it.serial }) { d ->
        if (d.linux) NewLinuxCard(v, d, onMessage) else NewRc32Card(v, d, onMessage)
    }
    // Boards with USB networking off (USB id 1001) without a link: only once their console said they are RC32s.
    // A linked one is shown on its link's card.
    items(
        devices.filter { !it.networking && it.serial !in linked && v.probes[it.serial]?.isRc32 == true },
        key = { "usb:off:" + it.serial },
    ) { d -> UsbOffCard(v, d) }
    if (v.config.usbLinks.isEmpty() && devices.none { it.networking || v.probes[it.serial]?.isRc32 == true }) item(key = "usb:empty") {
        Text(
            "No RC32 or SegAP board plugged in.",
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 4.dp),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun UsbLinkCard(v: UsbView, link: UsbLink, color: Color, onEdit: () -> Unit, onManage: () -> Unit, onMessage: (String) -> Unit) {
    val scope = rememberCoroutineScope()
    val switching = v.switching[link.id]
    val probe = v.probes[link.serial]
    val line = usbLinkLine(link, v.usb, switching, safeMode = probe?.safeMode == true)
    val error = v.errors[link.id]
    val manageable = v.available && usbLinkManageable(link, v.usb)
    val devices = v.remote.count { it.linkId == link.id }
    val reach = link.canReach.mapNotNull { v.config.networkName(it) }
    val reachIn = (v.config.groups.filter { link.id in it.canReach }.map { it.name } +
        v.config.usbLinks.filter { link.id in it.canReach }.map { it.name })
    val greyReason = if (v.available) null else HotspotController.USB_NEEDS_ROOT
    val dim = Modifier.unavailable(greyReason).alpha(if (link.enabled) 1f else 0.5f)

    fun run(action: UsbAction) {
        scope.launch {
            // Errors land in the controller's usbErrors and show on this card.
            when (action) {
                UsbAction.SET_UP, UsbAction.SWITCH_TO_LAN -> HotspotController.setUpRc32(link.id)
                UsbAction.MOVE_SUBNET -> HotspotController.moveRc32Subnet(link.id)
                UsbAction.TURN_ON_USB -> HotspotController.enableRc32Usb(link.serial, link.mode)
            }
        }
    }

    Card(Modifier.fillMaxWidth().clickable(enabled = greyReason == null, onClick = onEdit)) {
        Row(Modifier.height(IntrinsicSize.Min)) {
            Box(Modifier.width(6.dp).fillMaxHeight().background(color, RoundedCornerShape(topStart = 12.dp, bottomStart = 12.dp)).then(dim))
            Column(Modifier.padding(14.dp).weight(1f)) {
                Row(dim, verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Default.Usb, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(
                        link.name,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(onClick = onManage, enabled = manageable, modifier = Modifier.size(40.dp)) {
                        Icon(Icons.Default.Router, contentDescription = "Manage RC32 ${link.name}", modifier = Modifier.size(20.dp))
                    }
                    IconButton(onClick = onEdit, modifier = Modifier.size(40.dp)) {
                        Icon(Icons.Default.Edit, contentDescription = "Edit ${link.name}", modifier = Modifier.size(20.dp))
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        line.text + if (switching != null && v.hotspotBusy != null) " - waiting for the hotspot to finish ${v.hotspotBusy.trimEnd('.').lowercase()}" else "",
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (line.problem) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = dim.weight(1f),
                    )
                    Switch(
                        checked = link.enabled,
                        enabled = v.available,
                        onCheckedChange = { on ->
                            val msg = HotspotController.setUsbLinkEnabled(link.id, on)
                                ?: ("${link.name} switched ${if (on) "on" else "off"}" + if (v.hotspotRunning) " - the hotspot keeps running" else "")
                            onMessage(msg)
                        },
                        modifier = Modifier.semantics { contentDescription = "${link.name} on or off" },
                    )
                }
                if (switching != null) LinearProgressIndicator(Modifier.fillMaxWidth().padding(vertical = 4.dp))
                if (line.action != null && switching == null && v.available) {
                    OutlinedButton(onClick = { run(line.action) }, modifier = Modifier.padding(top = 2.dp)) { Text(line.action.label) }
                }
                if (error != null) Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(error, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.weight(1f))
                    TextButton(onClick = { HotspotController.clearUsbError(link.id) }) { Text("Dismiss") }
                }
                FlowRow(dim.padding(top = 2.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Tag(if (link.isPhoneRouter) "Phone is the router" else "RC32 is the router")
                    if (!link.enabled) Tag("Switched off")
                    if (link.isPhoneRouter) {
                        Tag(if (link.internet) "Internet" else "No internet")
                        if (link.tailscale) Tag("Tailscale")
                        if (link.managedHalow) Tag("Managed HaLow")
                    } else if (link.internetSource) Tag("Internet source")
                    if (reach.isNotEmpty()) Tag("Can reach ${reach.joinToString(", ")}")
                    if (reachIn.isNotEmpty()) Tag("Reached from ${reachIn.joinToString(", ")}")
                    if (devices > 0) Tag("$devices device${if (devices == 1) "" else "s"} via HaLow")
                    usbUnitsMgmtTag(v.units[link.id].orEmpty())?.let { Tag(it) }
                }
            }
        }
    }
}

/** An RC32 plugged in with USB networking on that has no link yet. */
@Composable
private fun NewRc32Card(v: UsbView, d: UsbDevice, onMessage: (String) -> Unit) {
    val probe = v.probes[d.serial]
    val name = probe?.status?.hostname?.takeIf { it.isNotBlank() }
    val fw = d.fw ?: probe?.status?.fw
    var askPrepare by remember { mutableStateOf(false) }
    if (askPrepare) PrepareRc32Dialog(d.serial, name ?: "RC32 ${d.serial.takeLast(4)}") { askPrepare = false }
    Card(Modifier.fillMaxWidth(), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)) {
        Column {
            Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.Usb, contentDescription = null)
                Spacer(Modifier.width(10.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        listOfNotNull("New RC32 plugged in", name, fw?.let { "firmware $it" }).joinToString(" · "),
                        style = MaterialTheme.typography.titleSmall,
                    )
                    Text(
                        "Add it to use it: first as \"RC32 is the router\" - the phone gets an address from it. You can change the direction after.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Spacer(Modifier.width(8.dp))
                FilledTonalButton(onClick = {
                    HotspotController.addUsbLink(d.serial).fold(
                        onSuccess = { id -> onMessage("${HotspotController.config.value.usbLink(id)?.name ?: "RC32"} added - the phone gets an address from it") },
                        onFailure = { onMessage(it.message ?: "Couldn't add the RC32") },
                    )
                }) { Text("Add") }
            }
            // A unit visited on its own (a station): auto-updates and new passwords, without adding it.
            if (d.tty != null && v.switching[d.serial] == null) {
                TextButton(onClick = { askPrepare = true }, modifier = Modifier.padding(start = 6.dp, bottom = 4.dp)) { Text("Prepare for management...") }
            }
        }
    }
}

/** A board with USB networking off (USB id 1001) that said it is an RC32: offer to turn it on, unless in safe mode. */
@Composable
private fun UsbOffCard(v: UsbView, d: UsbDevice) {
    val scope = rememberCoroutineScope()
    val probe = v.probes[d.serial] ?: return
    val name = probe.status?.hostname?.takeIf { it.isNotBlank() }
    val switching = v.switching[d.serial]
    val error = v.errors[d.serial]
    var askPrepare by remember { mutableStateOf(false) }
    if (askPrepare) PrepareRc32Dialog(d.serial, name ?: "RC32 ${d.serial.takeLast(4)}") { askPrepare = false }
    Card(Modifier.fillMaxWidth(), colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Default.Usb, contentDescription = null)
                Spacer(Modifier.width(10.dp))
                Text(
                    listOfNotNull(
                        if (probe.safeMode) "RC32 in flashing/safe mode" else "RC32 with USB networking off",
                        name, probe.status?.fw?.let { "firmware $it" },
                    ).joinToString(" · "),
                    style = MaterialTheme.typography.titleSmall,
                    modifier = Modifier.weight(1f),
                )
            }
            Text(
                if (probe.safeMode) "Its USB networking is paused until it restarts normally (unplug it and plug it in again)."
                else "Turning it on restarts the RC32 (about 15 s); SegAP then adds it as \"RC32 is the router\".",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (switching != null) {
                Text(switching, style = MaterialTheme.typography.bodyMedium)
                LinearProgressIndicator(Modifier.fillMaxWidth())
            } else if (!probe.safeMode) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { scope.launch { HotspotController.enableRc32Usb(d.serial) } }) { Text("Turn it on") }
                    if (d.tty != null) TextButton(onClick = { askPrepare = true }) { Text("Prepare for management...") }
                }
            }
            if (error != null) Row(verticalAlignment = Alignment.CenterVertically) {
                Text(error, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.weight(1f))
                TextButton(onClick = { HotspotController.clearUsbError(d.serial) }) { Text("Dismiss") }
            }
        }
    }
}
