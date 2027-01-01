package com.oshri.multihotspot.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Usb
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.InputChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.rc32.LinuxBoard
import com.oshri.multihotspot.rc32.LinuxBoards
import com.oshri.multihotspot.rc32.Rc32Status
import com.oshri.multihotspot.rc32.UsbOps
import kotlinx.coroutines.launch

/**
 * USB link [id] of a board that runs SegAP itself (LinuxBoard): what the board says of itself, its role, and the link's
 * own settings, as [UsbLinkEditScreen] has them for an RC32. Everything else of the board is on its own page
 * ([onOpenPage]). Saving applies at once; the role changes on its own, right away, because the board changes with it.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun LinuxLinkEditScreen(id: String, onDone: () -> Unit, onOpenPage: () -> Unit) {
    val config by HotspotController.config.collectAsStateWithLifecycle()
    val usb by HotspotController.usb.collectAsStateWithLifecycle()
    val usbAvailable by HotspotController.usbAvailable.collectAsStateWithLifecycle()
    val switchingAll by HotspotController.usbSwitching.collectAsStateWithLifecycle()
    val usbErrors by HotspotController.usbErrors.collectAsStateWithLifecycle()
    val boards by LinuxBoards.states.collectAsStateWithLifecycle()
    val showMessage = LocalShowMessage.current
    val scope = rememberCoroutineScope()

    val original = remember { config.usbLink(id) }
    if (original == null) {
        LaunchedEffect(Unit) { onDone() }
        return
    }
    // The role and the addresses that go with it are the saved ones: a board that goes back takes them back.
    val saved = config.usbLink(id) ?: original
    val serial = original.serial
    DisposableEffect(serial) {
        LinuxBoards.hold(serial)
        onDispose { LinuxBoards.release(serial) }
    }

    var name by remember { mutableStateOf(original.name) }
    var gateway by remember(saved.gateway) { mutableStateOf(saved.gateway) }
    var prefix by remember(saved.prefix) { mutableStateOf(saved.prefix.toString()) }
    var peerIp by remember(saved.peerIp) { mutableStateOf(saved.peerIp) }
    var dns1 by remember(saved.dns1) { mutableStateOf(saved.dns1) }
    var dns2 by remember(saved.dns2) { mutableStateOf(saved.dns2) }
    var internet by remember { mutableStateOf(original.internet) }
    var tailscale by remember { mutableStateOf(original.tailscale) }
    var reach by remember { mutableStateOf(original.canReach.toSet()) }
    var subnets by remember { mutableStateOf(original.remoteSubnets) }
    var newSubnet by remember { mutableStateOf("") }
    var internetSource by remember { mutableStateOf(original.internetSource) }
    var otherApps by remember { mutableStateOf(original.otherAppsMayReach) }
    // Which Wi-Fi networks may reach this link's side: saved in the networks' own access lists.
    var reachIn by remember { mutableStateOf(config.groups.filter { id in it.canReach }.map { it.id }.toSet()) }
    var errors by remember { mutableStateOf<List<String>>(emptyList()) }
    var confirmDelete by remember { mutableStateOf(false) }
    var askRole by remember { mutableStateOf<UsbLinkMode?>(null) }
    var askMove by remember { mutableStateOf(false) }

    val device = usb?.device(serial)
    val plugged = device != null
    val board = boards[serial]
    val st = board?.now(device)
    val switching = switchingAll[id]
    val locked = st?.usb?.hostMaySwitch == false
    val line = linuxLinkLine(saved, usb, switching, board)
    val pageProblem = boardPageProblem(saved, usb, st)
    val canChange = plugged && switching == null && st != null && !locked && saved.enabled

    fun build(): UsbLink = saved.copy(
        name = name.trim(), gateway = gateway.trim(), prefix = prefix.toIntOrNull() ?: -1, peerIp = peerIp.trim(),
        dns1 = dns1.trim(), dns2 = dns2.trim(), internet = internet, tailscale = tailscale,
        canReach = (config.groups.map { it.id } + config.usbLinks.map { it.id }).filter { it in reach && it != id },
        remoteSubnets = (subnets + listOf(newSubnet.trim()).filter { it.isNotEmpty() }).distinct(),
        internetSource = internetSource, otherAppsMayReach = otherApps,
    )

    fun save() {
        val l = build()
        val groups = config.groups.map { g ->
            if (g.id in reachIn) g.copy(canReach = if (id in g.canReach) g.canReach else g.canReach + id)
            else g.copy(canReach = g.canReach - id)
        }
        val candidate = config.copy(usbLinks = config.usbLinks.map { if (it.id == id) l else it }, groups = groups)
        val problems = HotspotController.saveUsbLink(candidate, id)
        if (problems.isNotEmpty()) { errors = problems.map { LinuxBoard.words(it) }; return }
        val told = plugged && l.enabled && l.isPhoneRouter && UsbOps.addressingChanged(saved, l)
        showMessage(if (told) "Saved - the board gets its new address and reconnects (a few seconds)" else "Saved - applied to the USB link")
        onDone()
    }

    /** Runs a change of the board; most errors show below ([usbErrors]). */
    fun run(change: suspend () -> String?) { scope.launch { unshownError(id, change())?.let(showMessage) } }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Edit ${original.name}") },
                navigationIcon = { IconButton(onClick = onDone) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } },
                actions = {
                    IconButton(onClick = { LinuxBoards.refresh(serial) }, enabled = plugged) { Icon(Icons.Default.Refresh, contentDescription = "Ask the board again") }
                    IconButton(onClick = { confirmDelete = true }) { Icon(Icons.Default.Delete, contentDescription = "Delete USB link") }
                },
            )
        },
        snackbarHost = { SnackbarHost(LocalSnackbar.current) },
    ) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding).imePadding().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (errors.isNotEmpty()) MessageCard("Please fix", errors.joinToString("\n") { "• $it" }, error = true)
            OutlinedTextField(name, { name = it }, label = { Text("Name (only shown in this app)") }, singleLine = true, modifier = Modifier.fillMaxWidth())

            Gated(usbAvailable, HotspotController.USB_NEEDS_ROOT) {
                SectionLabel("Board")
                if (st != null) BoardLines(st)
                else (device?.let { boardSilence(it, board) } ?: ("Not plugged in." to false)).let { (text, problem) -> BoardHint(text, error = problem) }
                if (switching == null) StaleBoard(device, board)
                OutlinedButton(onClick = onOpenPage, enabled = pageProblem == null) { Text(OPEN_BOARD_PAGE) }
                BoardHint(pageProblem ?: "Everything else of this board is set there. Sign in with the board's own password.")

                SectionLabel("LAN or WAN", "$BOARD_LAN.\n\n$BOARD_WAN.\n\n$BOARD_RECONNECTS")
                if (locked) BoardHint(LinuxBoard.LOCKED)
                else Column {
                    OptionRow(BOARD_LAN, !saved.isPhoneRouter, enabled = canChange) { if (saved.isPhoneRouter) askRole = UsbLinkMode.RC32_ROUTER }
                    OptionRow(BOARD_WAN, saved.isPhoneRouter, enabled = canChange) { if (!saved.isPhoneRouter) askRole = UsbLinkMode.PHONE_ROUTER }
                }
                Text(
                    line.text, style = MaterialTheme.typography.bodyMedium,
                    color = if (line.problem) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (switching != null) LinearProgressIndicator(Modifier.fillMaxWidth())
                else line.action?.let { a -> OutlinedButton(onClick = { run { runLinuxAction(saved, a) } }) { Text(linuxActionLabel(a)) } }
                usbErrors[id]?.let { e ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(LinuxBoard.words(e), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.weight(1f))
                        TextButton(onClick = { HotspotController.clearUsbError(id) }) { Text("Dismiss") }
                    }
                }
                if (!plugged) BoardHint("Plug the board in to change it: SegAP changes the board and the link together.")
                else if (!saved.enabled) BoardHint("The link is switched off: switch it on in the Networks tab first.")

                if (saved.isPhoneRouter) {
                    SectionLabel(
                        "Addressing",
                        "SegAP gives the board these when you save (it reconnects). The phone runs no DHCP server here: the board's address is fixed.",
                    )
                    val fixed = locked
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        AddressField(gateway, { gateway = it }, "Phone's address", !fixed, Modifier.weight(2f))
                        OutlinedTextField(prefix, { prefix = it.filter(Char::isDigit).take(2) }, label = { Text("Prefix /") }, singleLine = true, enabled = !fixed,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), modifier = Modifier.weight(1f))
                    }
                    val cidr = build().networkCidr
                    if (cidr.isNotEmpty()) BoardHint("Subnet $cidr · mask ${Ipv4.format(Ipv4.mask(prefix.toIntOrNull()?.coerceIn(0, 32) ?: 24))}")
                    AddressField(peerIp, { peerIp = it }, "Board's address", !fixed, Modifier.fillMaxWidth())
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        AddressField(dns1, { dns1 = it }, "DNS 1 for the board", !fixed, Modifier.weight(1f))
                        AddressField(dns2, { dns2 = it }, "DNS 2 (optional)", !fixed, Modifier.weight(1f))
                    }

                    SectionLabel("Access")
                    SwitchRow("Internet access", "The board uses the phone's internet connection.", internet) { internet = it }
                    SwitchRow(
                        "Reach your tailnet (Tailscale app)",
                        "The board reaches your tailnet (100.x) through the phone. Requires the Tailscale app on this phone to be connected.",
                        tailscale,
                    ) { tailscale = it }
                } else {
                    SectionLabel("Board's network")
                    BoardHint("The board picks it (192.168.170-249.x). If it clashes with one of the phone's networks, move it.")
                    OutlinedButton(onClick = { askMove = true }, enabled = canChange && st?.usbMode == "lan") { Text("Move it to another subnet") }

                    SectionLabel("Internet", "The phone's own apps keep using the phone's connection.")
                    SwitchRow(
                        "Use as internet source for the hotspot",
                        "When the board has internet, the hotspot's devices use it - only the internet, not the board's own networks. Otherwise the phone's own connection.",
                        internetSource,
                    ) { internetSource = it }
                }

                SectionLabel("Access to other networks", "Devices on the board's side can open connections to devices in the selected networks. One-way: those can only answer.")
                val links = config.usbLinks.filter { it.id != id }
                if (config.groups.isEmpty() && links.isEmpty()) BoardHint("There are no other networks.") else {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        config.groups.forEach { g ->
                            FilterChip(selected = g.id in reach, onClick = { reach = if (g.id in reach) reach - g.id else reach + g.id }, label = { Text("${g.name} · ${g.networkCidr}") })
                        }
                        links.forEach { l ->
                            FilterChip(
                                selected = l.id in reach,
                                onClick = { reach = if (l.id in reach) reach - l.id else reach + l.id },
                                label = { Text(l.name) },
                                leadingIcon = { Icon(Icons.Default.Usb, contentDescription = "USB link", modifier = Modifier.size(18.dp)) },
                            )
                        }
                    }
                }

                SectionLabel(
                    "Which Wi-Fi networks may reach the board's side",
                    "Their devices can open connections to the board and the networks behind it. One-way: the board's side can only answer. " +
                        "In LAN the board itself decides which of its networks can be reached over USB (its page, USB).",
                )
                if (config.groups.isEmpty()) BoardHint("There are no Wi-Fi networks.") else {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        config.groups.forEach { g ->
                            FilterChip(selected = g.id in reachIn, onClick = { reachIn = if (g.id in reachIn) reachIn - g.id else reachIn + g.id }, label = { Text(g.name) })
                        }
                    }
                }

                SectionLabel("Networks behind the board (optional)", "Subnets the board serves itself, so the phone's networks can reach them through it. Like 10.192.0.0/24.")
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    subnets.forEach { s ->
                        InputChip(
                            selected = false,
                            onClick = { subnets = subnets - s },
                            label = { Text(s) },
                            trailingIcon = { Icon(Icons.Default.Close, contentDescription = "Remove $s", modifier = Modifier.size(18.dp)) },
                        )
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(newSubnet, { newSubnet = it.trim() }, label = { Text("Subnet") }, singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri), modifier = Modifier.weight(1f))
                    OutlinedButton(onClick = {
                        if (newSubnet.isNotEmpty() && newSubnet !in subnets) subnets = subnets + newSubnet
                        newSubnet = ""
                    }, enabled = newSubnet.isNotEmpty()) { Text("Add") }
                }

                SectionLabel("Other apps")
                SwitchRow(
                    "Let other apps on this phone reach the board",
                    "Off: only SegAP can open the board's page and the networks behind it. On: other apps can too, but never the internet through the board: " +
                        "the phone keeps its own connection.",
                    otherApps,
                ) { otherApps = it }
            }

            HorizontalDivider(Modifier.padding(vertical = 8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { save() }) { Text("Save") }
                TextButton(onClick = onDone) { Text("Cancel") }
            }
            BoardHint("Saving applies at once; the hotspot keeps running.")
            Spacer(Modifier.height(32.dp))
        }
    }

    askRole?.let { mode ->
        val wan = mode == UsbLinkMode.PHONE_ROUTER
        BoardDialog(
            title = if (wan) "Switch the board to WAN?" else "Switch the board to LAN?",
            text = (if (wan) "$BOARD_WAN, at the address ${saved.peerIp}." else "$BOARD_LAN (\"Use as internet source for the hotspot\").") +
                " $BOARD_RECONNECTS Other changes on this screen aren't saved by this: save them afterwards.",
            confirm = "Switch",
            onConfirm = { run { HotspotController.setUsbLinkDirection(id, mode) } },
            onClose = { askRole = null },
        )
    }
    if (askMove) BoardDialog(
        title = "Move the board to another subnet?",
        text = "The board's USB network gets a free subnet in 192.168.170-249.x. $BOARD_RECONNECTS",
        confirm = "Move",
        onConfirm = { run { HotspotController.moveRc32Subnet(id) } },
        onClose = { askMove = false },
    )
    if (confirmDelete) BoardDialog(
        title = "Delete ${original.name}?",
        text = "SegAP stops using this board and its USB link goes down now. Networks lose their access to it. The board keeps its own settings.",
        confirm = "Delete",
        onConfirm = {
            showMessage(HotspotController.deleteUsbLink(id) ?: "${original.name} deleted")
            onDone()
        },
        onClose = { confirmDelete = false },
    )
}

/** What the board says of itself: name, model, version, role, address, internet, and what its owner should know. */
@Composable
private fun BoardLines(st: Rc32Status) {
    val rows = listOf(
        "Name" to st.hostname,
        "Model" to st.board,
        "SegAP" to st.fw,
        "USB port" to LinuxBoard.roleWord(st.usbMode),
        "Address" to boardAddress(st).orEmpty(),
        "Internet" to boardInternet(st).orEmpty(),
    )
    Column {
        rows.filter { it.second.isNotBlank() }.forEach { (k, v) -> Text("$k: $v", style = MaterialTheme.typography.bodyMedium) }
        if (st.usb.notice.isNotBlank()) BoardHint("The board says: ${st.usb.notice}")
    }
}

@Composable
private fun AddressField(value: String, onChange: (String) -> Unit, label: String, enabled: Boolean, modifier: Modifier) = OutlinedTextField(
    value, onChange, label = { Text(label) }, singleLine = true, enabled = enabled,
    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = modifier,
)

@Composable
private fun BoardDialog(title: String, text: String, confirm: String, onConfirm: () -> Unit, onClose: () -> Unit) = AlertDialog(
    onDismissRequest = onClose,
    title = { Text(title) },
    text = { Text(text) },
    confirmButton = { TextButton(onClick = { onClose(); onConfirm() }) { Text(confirm) } },
    dismissButton = { TextButton(onClick = onClose) { Text("Cancel") } },
)

@Composable
private fun BoardHint(text: String, error: Boolean = false) = Text(
    text, style = MaterialTheme.typography.bodySmall,
    color = if (error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
)
