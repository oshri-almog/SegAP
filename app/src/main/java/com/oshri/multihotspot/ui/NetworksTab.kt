package com.oshri.multihotspot.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.QrCode2
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.Card
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.Group
import com.oshri.multihotspot.model.Validation
import com.oshri.multihotspot.model.shizukuNetwork
import com.oshri.multihotspot.rc32.LinuxBoards
import com.oshri.multihotspot.rc32.Rc32Manager
import com.oshri.multihotspot.rc32.unitMgmt
import kotlinx.coroutines.launch

/**
 * Tab 3: the networks (one password each), then the RC32s on USB. Editing opens [GroupEditScreen] or
 * [UsbLinkEditScreen] over the tabs; [onManageRc32] opens Manage RC32.
 */
@Composable
fun NetworksTab(
    padding: PaddingValues,
    onEditGroup: (String?) -> Unit,
    onEditUsbLink: (String) -> Unit,
    onManageRc32: (String) -> Unit,
) {
    val config by HotspotController.config.collectAsStateWithLifecycle()
    val status by HotspotController.status.collectAsStateWithLifecycle()
    val busy by HotspotController.busy.collectAsStateWithLifecycle()
    val usbAvailable by HotspotController.usbAvailable.collectAsStateWithLifecycle()
    val usb by HotspotController.usb.collectAsStateWithLifecycle()
    val usbSwitching by HotspotController.usbSwitching.collectAsStateWithLifecycle()
    val usbErrors by HotspotController.usbErrors.collectAsStateWithLifecycle()
    val usbProbes by HotspotController.usbProbes.collectAsStateWithLifecycle()
    val remote by Rc32Manager.remoteDevices.collectAsStateWithLifecycle()
    val rc32 by Rc32Manager.states.collectAsStateWithLifecycle()
    val linux by LinuxBoards.known.collectAsStateWithLifecycle()
    val boards by LinuxBoards.states.collectAsStateWithLifecycle()
    // What a board says of itself changes without a new plug-in (its internet, whether the phone may switch it).
    val boardsHere = usb?.devices.orEmpty().filter { it.linux }.map { it.serial }.toSet()
    DisposableEffect(boardsHere) {
        boardsHere.forEach(LinuxBoards::hold)
        onDispose { boardsHere.forEach(LinuxBoards::release) }
    }
    val showMessage = LocalShowMessage.current
    var qrFor by remember { mutableStateOf<Group?>(null) }
    val caps = capabilities()
    val snackbar = LocalSnackbar.current
    val scope = rememberCoroutineScope()
    val running = status.state == EngineState.RUNNING
    val shizukuNet = config.shizukuNetwork()
    val canAdd = config.groups.size < Validation.MAX_GROUPS && caps.multipleNetworks

    LazyColumn(
        modifier = Modifier.fillMaxSize().padding(padding),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            SectionHeader(
                "One Wi-Fi name, one password each",
                actionLabel = if (canAdd) "Add" else null,
                help = if (!caps.multipleNetworks) "With the Shizuku engine there is one network: devices join \"${config.ssid}\" " +
                    "with ${shizukuNet?.name ?: "the first switched-on network"}'s password (the first network that is " +
                    "switched on). Running the others too needs root."
                else "Devices joining \"${config.ssid}\" land in the network whose password they used. A switched-off " +
                    "network's password doesn't work. You can have up to ${Validation.MAX_GROUPS} networks.",
            ) { onEditGroup(null) }
        }
        items(config.groups, key = { it.id }) { g ->
            val idx = config.groups.indexOf(g)
            GroupCard(
                // Shizuku runs one network: the first one switched on.
                greyReason = if (!caps.multipleNetworks && g.enabled && g.id != shizukuNet?.id) NEEDS_ROOT else null,
                // Off switches apply at once, so not while the hotspot is starting or stopping.
                switchEnabled = busy == null,
                onSwitch = { on ->
                    val msg = HotspotController.setNetworkEnabled(g.id, on)
                        ?: "${g.name} switched ${if (on) "on" else "off"}".takeIf { running }?.plus(" - the hotspot restarts with it")
                    if (msg != null) scope.launch { snackbar.showSnackbar(msg) }
                },
                rootDetails = caps.firewall,
                isolationShown = caps.deviceIsolation,
                group = g,
                color = groupColor(idx),
                connected = status.clients.count { it.groupId == g.id },
                strictIsolation = config.strictIsolation,
                // Access may point at USB links too.
                reachNames = g.canReach.mapNotNull { id -> config.networkName(id) },
                onEdit = { onEditGroup(g.id) },
                onQr = { qrFor = g },
            )
        }
        usbNetworksSection(
            UsbView(
                config, usbAvailable, usb, usbSwitching, usbErrors, usbProbes, remote, busy, running,
                units = config.usbLinks.associate { l ->
                    val st = rc32[l.id]
                    l.id to st?.clients?.units.orEmpty().map { u -> if (u.self) unitMgmt(u, st?.status, l.serial) else unitMgmt(u, null) }
                },
                linux = linux, boards = boards,
            ),
            onEdit = onEditUsbLink,
            onManage = onManageRc32,
            onMessage = showMessage,
        )
        item { Spacer(Modifier.height(8.dp)) }
    }

    qrFor?.let { g ->
        WifiQrDialog(ssid = config.ssid, networkName = g.name, password = g.password, hidden = config.hidden, onDismiss = { qrFor = null })
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun GroupCard(
    /** Why this network can't run with the engine in use (greyed out, but its switch still works). */
    greyReason: String?,
    switchEnabled: Boolean,
    onSwitch: (Boolean) -> Unit,
    /** Addresses, firewall and Tailscale tags apply (root engine). */
    rootDetails: Boolean,
    isolationShown: Boolean,
    group: Group,
    color: Color,
    connected: Int,
    strictIsolation: Boolean,
    reachNames: List<String>,
    onEdit: () -> Unit,
    onQr: () -> Unit,
) {
    var showPw by remember { mutableStateOf(false) }
    val clipboard = LocalClipboardManager.current
    // Greyed out (engine can't run it) or dimmed (switched off); the on/off switch stays usable either way.
    val dim = Modifier.unavailable(greyReason).alpha(if (group.enabled) 1f else 0.5f)
    Card(Modifier.fillMaxWidth().clickable(enabled = greyReason == null, onClick = onEdit)) {
        Row(Modifier.height(IntrinsicSize.Min)) {
            Box(Modifier.width(6.dp).fillMaxHeight().background(color, RoundedCornerShape(topStart = 12.dp, bottomStart = 12.dp)).then(dim))
            Column(Modifier.padding(14.dp).weight(1f)) {
                // Title row: name, password, then show / QR / copy, then edit.
                Row(dim, verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        group.name,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        // Not weighted: the password takes all remaining space, so the buttons sit at the right edge.
                        modifier = Modifier.widthIn(max = 140.dp),
                    )
                    Spacer(Modifier.width(10.dp))
                    Text(
                        if (showPw) group.password else "•".repeat(8),
                        fontFamily = FontFamily.Monospace,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    CardIconButton(
                        if (showPw) Icons.Default.VisibilityOff else Icons.Default.Visibility,
                        if (showPw) "Hide password" else "Show password",
                    ) { showPw = !showPw }
                    CardIconButton(Icons.Default.QrCode2, "Show QR code for ${group.name}", onQr)
                    CardIconButton(Icons.Default.ContentCopy, "Copy password") { clipboard.setText(AnnotatedString(group.password)) }
                    CardIconButton(Icons.Default.Edit, "Edit ${group.name}", onEdit)
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        if (rootDetails) "${group.networkCidr} · gateway ${group.gateway}" else "Addresses chosen by Android",
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = dim.weight(1f),
                    )
                    Switch(
                        checked = group.enabled,
                        onCheckedChange = onSwitch,
                        enabled = switchEnabled,
                        modifier = Modifier.semantics { contentDescription = "${group.name} on or off" },
                    )
                }
                FlowRow(dim.padding(top = 2.dp), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    if (!group.enabled) Tag("Switched off")
                    if (rootDetails) {
                        Tag(if (group.internet) "Internet" else "No internet")
                        if (group.tailscale) Tag("Tailscale")
                        if (group.usesExitNode) Tag("Exit node: ${group.exitNodeName.ifBlank { group.exitNodeIp }}")
                        if (group.shareSubnet) Tag("Shared with tailnet")
                        if (reachNames.isNotEmpty()) Tag("Can reach ${reachNames.joinToString(", ")}")
                    } else Tag("Internet")
                    if (isolationShown) Tag(
                        when {
                            rootDetails && !strictIsolation -> "Not isolated (strict isolation off)"
                            group.devicesSeeEachOther -> "Devices see each other"
                            else -> "Devices isolated"
                        }
                    )
                    if (connected > 0) Tag("$connected online")
                }
            }
        }
    }
}

/** Compact icon button so four fit next to the name and password on a phone-width card. */
@Composable
private fun CardIconButton(icon: androidx.compose.ui.graphics.vector.ImageVector, description: String, onClick: () -> Unit) {
    IconButton(onClick = onClick, modifier = Modifier.size(40.dp)) {
        Icon(icon, contentDescription = description, modifier = Modifier.size(20.dp))
    }
}
