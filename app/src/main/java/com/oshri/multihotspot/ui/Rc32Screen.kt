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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.OpenInBrowser
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.mgmt.MgmtAgent
import com.oshri.multihotspot.rc32.Rc32Api
import com.oshri.multihotspot.rc32.Rc32Error
import com.oshri.multihotspot.rc32.Rc32Fwup
import com.oshri.multihotspot.rc32.Rc32Manager
import com.oshri.multihotspot.rc32.Rc32Status
import com.oshri.multihotspot.rc32.Rc32Unit
import com.oshri.multihotspot.rc32.UnitMgmt
import com.oshri.multihotspot.rc32.UsbOps
import com.oshri.multihotspot.rc32.factoryMac
import com.oshri.multihotspot.rc32.unitMgmt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * "Manage RC32" (over the tabs): the RC32 of USB link [linkId], through its own API: its status, its main settings,
 * restart, firmware update, its full web pages ([onOpenWeb]), the HaLowRouter units and the devices in its network.
 * Its USB mode is only shown: it changes together with the link ([onChangeDirection] opens the link editor), never
 * on its own. SegAP holds no management keys: while the phone is enrolled with a management server, the board and
 * each unit open their page there ([MANAGE_ON_SERVER]).
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun Rc32Screen(linkId: String, onDone: () -> Unit, onOpenWeb: () -> Unit, onChangeDirection: () -> Unit) {
    val config by HotspotController.config.collectAsStateWithLifecycle()
    val usb by HotspotController.usb.collectAsStateWithLifecycle()
    val usbAvailable by HotspotController.usbAvailable.collectAsStateWithLifecycle()
    val switchingAll by HotspotController.usbSwitching.collectAsStateWithLifecycle()
    val states by Rc32Manager.states.collectAsStateWithLifecycle()
    val mgmt by MgmtAgent.settings.collectAsStateWithLifecycle()
    val serverUrl = mgmt?.takeIf { !it.removed }?.serverUrl
    val uri = LocalUriHandler.current
    val showMessage = LocalShowMessage.current
    val scope = rememberCoroutineScope()

    val link = config.usbLink(linkId)
    if (link == null) {
        LaunchedEffect(Unit) { onDone() }
        return
    }
    val serial = link.serial
    val state = states[linkId]
    val st = state?.status
    val manageable = usbAvailable && usbLinkManageable(link, usb)
    val switching = switchingAll[linkId]

    /** The API now (null while the link is down): asked at each use, the RC32's address comes from the engine. */
    fun api(): Rc32Api? = Rc32Manager.api(linkId)

    LaunchedEffect(manageable) { if (manageable) Rc32Manager.refreshNow(linkId) }

    // The settings form, from the RC32's running config. Loaded again after the RC32 restarted (it was unreachable
    // meanwhile), so the form shows what it really runs.
    var loaded by remember { mutableStateOf<Rc32Settings?>(null) }
    var form by remember { mutableStateOf(Rc32Settings()) }
    var loadError by remember { mutableStateOf<String?>(null) }
    var adminPass by remember { mutableStateOf("") }
    var adminConfirm by remember { mutableStateOf("") }
    var formErrors by remember { mutableStateOf<List<String>>(emptyList()) }
    var confirmSave by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var reload by remember { mutableStateOf(0) }
    LaunchedEffect(manageable, loaded == null, reload) {
        if (!manageable || loaded != null) return@LaunchedEffect
        val a = api() ?: return@LaunchedEffect
        try {
            val s = Rc32Settings.from(a.config(), masked = st?.mgmt?.mask == true)
            loaded = s
            form = s
            loadError = null
        } catch (e: Rc32Error) {
            loadError = e.friendly
        } catch (e: Exception) {
            loadError = "Can't reach the RC32"
        }
    }
    // Settings that couldn't be read are read again once a call to the RC32 works (say the right password was
    // entered meanwhile).
    val lastOk = state?.lastOk ?: 0L
    LaunchedEffect(lastOk) { if (lastOk > 0 && loaded == null && loadError != null) reload++ }

    var confirmReboot by remember { mutableStateOf(false) }
    var fwup by remember { mutableStateOf<Rc32Fwup?>(null) }
    var fwMessage by remember { mutableStateOf<String?>(null) }
    var fwBusy by remember { mutableStateOf(false) }
    var confirmInstall by remember { mutableStateOf<String?>(null) }
    var askLogin by remember { mutableStateOf(false) }
    var askReset by remember { mutableStateOf(false) }
    var askPrepare by remember { mutableStateOf(false) }
    val plugged = usb?.device(serial)?.tty != null

    /** Follows the RC32's firmware update ([Rc32Api.fwupStatus]) while it checks or installs, for at most [maxS]. */
    suspend fun followFwup(maxS: Int) {
        repeat(maxS / 2) {
            delay(2_000)
            val a = api() ?: return
            val f = runCatching { a.fwupStatus() }.getOrNull() ?: return
            fwup = f
            if (f.state != "checking" && f.state != "downloading" && f.state != "flashing") return
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(st?.hostname?.takeIf { it.isNotBlank() } ?: link.name) },
                navigationIcon = { IconButton(onClick = onDone) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } },
                actions = {
                    IconButton(onClick = { Rc32Manager.refreshNow(linkId) }, enabled = manageable) { Icon(Icons.Default.Refresh, contentDescription = "Refresh") }
                    IconButton(onClick = onOpenWeb, enabled = manageable) { Icon(Icons.Default.OpenInBrowser, contentDescription = "Open full web UI") }
                },
            )
        },
        snackbarHost = { SnackbarHost(LocalSnackbar.current) },
    ) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding).imePadding().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (!usbAvailable) UnavailableNote(HotspotController.USB_NEEDS_ROOT)
            if (switching != null) {
                Text(switching, style = MaterialTheme.typography.bodyMedium)
                LinearProgressIndicator(Modifier.fillMaxWidth())
            } else if (!manageable) {
                val line = usbLinkLine(link, usb, null)
                MessageCard("The RC32 isn't reachable now", "${link.name}: ${line.text}", error = line.problem)
            }
            if (state?.wrongPassword == true) {
                MessageCard(
                    "Wrong RC32 password",
                    "The RC32 refuses SegAP's login. Enter the password it has, or set a new one over USB (no login needed there).",
                    error = true,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { askLogin = true }) { Text("Enter password") }
                    OutlinedButton(onClick = { askReset = true }, enabled = usbAvailable) { Text("Reset the RC32 password over USB") }
                }
            } else if (state?.error != null && manageable) Hint(state.error, error = true)
            if (st?.defaultPass == true) MessageCard(
                "Default password",
                "The RC32 still uses the default password (admin). Anyone who reaches it can sign in - set a new one below.",
                error = true,
            )

            SectionLabel("Status")
            if (st == null) Hint(if (manageable) "Asking the RC32..." else "Shown while the RC32 is reachable.")
            else Rc32StatusLines(st)
            // Read-only: the USB mode changes only together with the link (the link editor's direction).
            if (st != null) Text(
                rc32ModeText(st.usbMode) + (st.usb.ip.takeIf { it.isNotBlank() && it != "0.0.0.0" }?.let { " · $it" } ?: ""),
                style = MaterialTheme.typography.bodyMedium,
            )
            OutlinedButton(onClick = onChangeDirection) { Text("Change direction...") }

            SectionLabel("Settings")
            when {
                !manageable -> Hint("Shown while the RC32 is reachable.")
                loaded == null -> Hint(loadError ?: "Reading the RC32's settings...", error = loadError != null)
                else -> Rc32SettingsForm(
                    form = form,
                    onChange = { form = it },
                    halowModes = st?.halowModes?.takeIf { it.isNotEmpty() } ?: listOf("off", "ap", "sta", "mesh_gw", "mesh_point"),
                    regions = st?.regions,
                    adminPass = adminPass,
                    adminConfirm = adminConfirm,
                    onAdminPass = { adminPass = it },
                    onAdminConfirm = { adminConfirm = it },
                )
            }
            if (formErrors.isNotEmpty()) MessageCard("Please fix", formErrors.joinToString("\n") { "• $it" }, error = true)
            loaded?.let { old ->
                if (manageable) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = {
                        formErrors = form.problems(adminPass, adminConfirm)
                        if (formErrors.isNotEmpty()) return@Button
                        if (form.changesFrom(old, adminPass).length() == 0) showMessage("Nothing changed") else confirmSave = true
                    }, enabled = !saving) { Text(if (saving) "Saving..." else "Save") }
                    TextButton(onClick = { form = old; adminPass = ""; adminConfirm = ""; formErrors = emptyList() }, enabled = !saving) { Text("Discard") }
                }
            }

            SectionLabel("Actions")
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = { confirmReboot = true }, enabled = manageable) { Text("Restart") }
                OutlinedButton(onClick = onOpenWeb, enabled = manageable) { Text("Open full web UI") }
                OutlinedButton(onClick = { askPrepare = true }, enabled = usbAvailable && plugged && switching == null) { Text("Prepare for management...") }
                // The board's factory MAC is its USB serial (also when it isn't answering now).
                val fm = st?.mgmt?.fm ?: factoryMac(serial)
                if (serverUrl != null && fm != null) OutlinedButton(onClick = { uri.openUri(serverUnitUrl(serverUrl, fm)) }) { Text(MANAGE_ON_SERVER) }
            }
            val f = fwup
            when {
                f != null && f.newer && f.latest.isNotBlank() && f.state !in setOf("downloading", "flashing", "rebooting") -> {
                    Hint("Firmware ${f.latest} is available (installed: ${f.installed.ifBlank { st?.fw ?: "?" }}).")
                    Button(onClick = { confirmInstall = f.latest }, enabled = manageable && !fwBusy) { Text("Install ${f.latest}") }
                }
                f != null && f.state in setOf("downloading", "flashing", "rebooting") -> {
                    Hint(
                        "Installing ${f.installing.ifBlank { f.latest }}: ${f.state}" +
                            (if (f.total > 0) " (${f.done * 100 / f.total} %)" else "") + "... Don't unplug the RC32.",
                    )
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }
                else -> OutlinedButton(onClick = {
                    fwBusy = true
                    fwMessage = null
                    scope.launch {
                        val a = api()
                        fwMessage = if (a == null) "The RC32 isn't reachable now" else try {
                            fwup = a.fwupCheck()
                            followFwup(30)
                            val r = fwup
                            when {
                                r == null -> null
                                r.error.isNotBlank() -> "Couldn't check: ${r.error}"
                                r.state == "checking" -> "Still checking - try again in a moment."
                                !r.newer -> "Up to date (${r.installed.ifBlank { st?.fw ?: "?" }})."
                                else -> null
                            }
                        } catch (e: Rc32Error) {
                            e.friendly
                        } catch (e: Exception) {
                            "Can't reach the RC32"
                        }
                        fwBusy = false
                    }
                }, enabled = manageable && !fwBusy) { Text(if (fwBusy) "Checking..." else "Check for firmware update") }
            }
            fwMessage?.let { Hint(it) }

            SectionLabel("HaLow units")
            val units = state?.clients?.units
            when {
                units == null -> Hint(if (manageable) "Asking the RC32..." else "Shown while the RC32 is reachable.")
                units.isEmpty() -> Hint("No units.")
                else -> units.forEach { u ->
                    val m = if (u.self) unitMgmt(u, st, serial) else unitMgmt(u, null)
                    Rc32UnitRow(u, m, serverUrl?.let { url -> m?.fm?.let { fm -> { uri.openUri(serverUnitUrl(url, fm)) } } })
                }
            }

            SectionLabel("Devices on this RC32's network")
            val devices = state?.clients?.let { c ->
                Rc32Manager.mergeDevices(listOf(linkId to c), usb?.devices?.mapNotNull { it.hostMac }?.toSet() ?: emptySet())
            }
            when {
                devices == null -> Hint(if (manageable) "Asking the RC32..." else "Shown while the RC32 is reachable.")
                devices.isEmpty() -> Hint("No devices.")
                else -> devices.forEach { RemoteDeviceRow(it) }
            }
            Spacer(Modifier.height(32.dp))
        }
    }

    if (confirmSave) AlertDialog(
        onDismissRequest = { confirmSave = false },
        title = { Text("Save to the RC32?") },
        text = { Text("The RC32 restarts to apply (about 15 s). Devices on its HaLow network reconnect.") },
        confirmButton = {
            TextButton(onClick = {
                confirmSave = false
                val old = loaded ?: return@TextButton
                val changes = form.changesFrom(old, adminPass)
                val newPass = adminPass
                saving = true
                scope.launch {
                    val a = api()
                    if (a == null) {
                        saving = false
                        showMessage("The RC32 isn't reachable now")
                        return@launch
                    }
                    // Kept before sending: if SegAP misses the restart, it still knows what to try.
                    if (newPass.isNotEmpty()) Rc32Manager.logins.setPending(serial, newPass)
                    val err = try {
                        val r = a.postConfig(changes)
                        if (!r.ok) r.msg.ifBlank { "The RC32 refused the change" } else null
                    } catch (e: Rc32Error) {
                        // Refused for sure: forget the new password. No answer: it may have taken it, keep trying it.
                        if (newPass.isNotEmpty() && e !is Rc32Error.Unreachable) Rc32Manager.logins.clearPending(serial)
                        e.friendly
                    } catch (e: Exception) {
                        "Can't reach the RC32"
                    }
                    saving = false
                    if (err != null) {
                        formErrors = listOf(err)
                        return@launch
                    }
                    adminPass = ""
                    adminConfirm = ""
                    formErrors = emptyList()
                    showMessage("Saved - the RC32 restarts to apply (about 15 s)")
                    // Read again once it is back.
                    loaded = null
                }
            }) { Text("Save") }
        },
        dismissButton = { TextButton(onClick = { confirmSave = false }) { Text("Cancel") } },
    )

    if (confirmReboot) AlertDialog(
        onDismissRequest = { confirmReboot = false },
        title = { Text("Restart the RC32?") },
        text = { Text("It is back in about 15 s. Devices on its HaLow network reconnect.") },
        confirmButton = {
            TextButton(onClick = {
                confirmReboot = false
                scope.launch {
                    val a = api()
                    val err = if (a == null) "The RC32 isn't reachable now" else try {
                        a.reboot(); null
                    } catch (e: Rc32Error) {
                        e.friendly
                    } catch (e: Exception) {
                        "Can't reach the RC32"
                    }
                    showMessage(err ?: "The RC32 restarts (about 15 s)")
                }
            }) { Text("Restart") }
        },
        dismissButton = { TextButton(onClick = { confirmReboot = false }) { Text("Cancel") } },
    )

    confirmInstall?.let { version ->
        AlertDialog(
            onDismissRequest = { confirmInstall = null },
            title = { Text("Install firmware $version?") },
            text = { Text("The RC32 downloads it through its own internet connection and restarts (a few minutes). Don't unplug it meanwhile.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmInstall = null
                    fwBusy = true
                    scope.launch {
                        val a = api()
                        fwMessage = if (a == null) "The RC32 isn't reachable now" else try {
                            fwup = a.fwupInstall(version)
                            followFwup(600)
                            fwup?.error?.takeIf { it.isNotBlank() }?.let { "Install failed: $it" }
                        } catch (e: Rc32Error) {
                            e.friendly
                        } catch (e: Exception) {
                            "Can't reach the RC32"
                        }
                        fwBusy = false
                    }
                }) { Text("Install") }
            },
            dismissButton = { TextButton(onClick = { confirmInstall = null }) { Text("Cancel") } },
        )
    }

    if (askLogin) {
        val now = remember { Rc32Manager.logins.get(serial) }
        var user by remember { mutableStateOf(now.user) }
        var pass by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { askLogin = false },
            title = { Text("RC32 login") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(user, { user = it }, label = { Text("User") }, singleLine = true)
                    OutlinedTextField(pass, { pass = it }, label = { Text("Password") }, singleLine = true,
                        visualTransformation = PasswordVisualTransformation())
                    Hint("Kept on this phone; SegAP signs in to the RC32 with it.")
                }
            },
            confirmButton = {
                TextButton(enabled = pass.isNotEmpty(), onClick = {
                    Rc32Manager.logins.set(serial, user, pass)
                    askLogin = false
                    Rc32Manager.refreshNow(linkId)
                    if (loaded == null) reload++
                }) { Text("Save") }
            },
            dismissButton = { TextButton(onClick = { askLogin = false }) { Text("Cancel") } },
        )
    }

    if (askPrepare) PrepareRc32Dialog(serial, st?.hostname?.takeIf { it.isNotBlank() } ?: link.name) {
        askPrepare = false
        Rc32Manager.refreshNow(linkId)
        loaded = null
    }

    if (askReset) {
        var pass by remember { mutableStateOf("") }
        var confirm by remember { mutableStateOf("") }
        val problem = UsbOps.adminPassProblem(pass) ?: if (pass != confirm) "The two entries differ" else null
        AlertDialog(
            onDismissRequest = { askReset = false },
            title = { Text("Reset the RC32 password over USB") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("SegAP sets it through the RC32's USB console (no login needed there). The RC32 restarts (about 15 s).")
                    OutlinedTextField(pass, { pass = it }, label = { Text("New password") }, singleLine = true,
                        visualTransformation = PasswordVisualTransformation())
                    OutlinedTextField(confirm, { confirm = it }, label = { Text("New password again") }, singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        isError = pass.isNotEmpty() && problem != null,
                        supportingText = { if (pass.isNotEmpty()) problem?.let { Text(it) } })
                }
            },
            confirmButton = {
                TextButton(enabled = problem == null, onClick = {
                    askReset = false
                    scope.launch {
                        val err = HotspotController.resetRc32Password(serial, pass)
                        if (err != null) HotspotController.clearUsbError(linkId)
                        showMessage(err ?: "Password set - the RC32 restarts (about 15 s)")
                    }
                }) { Text("Set password") }
            },
            dismissButton = { TextButton(onClick = { askReset = false }) { Text("Cancel") } },
        )
    }
}

/** A HaLowRouter unit of the RC32's network: its name, address and firmware, its signed management. */
@Composable
private fun Rc32UnitRow(u: Rc32Unit, m: UnitMgmt?, onManageOnServer: (() -> Unit)?) {
    Card(Modifier.fillMaxWidth()) {
        Row(Modifier.padding(start = 12.dp, top = 8.dp, bottom = 8.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(u.name, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f, fill = false))
                    if (u.self) { Spacer(Modifier.width(6.dp)); Tag("this RC32") }
                    m?.let { unitMgmtTag(it) }?.let { Spacer(Modifier.width(6.dp)); Tag(it) }
                }
                Text(
                    listOfNotNull(u.ip.takeIf { it.isNotBlank() && it != "0.0.0.0" }, u.fw.takeIf { it.isNotBlank() }?.let { "HaLowRouter $it" })
                        .joinToString(" · ").ifBlank { "address unknown" },
                    style = MaterialTheme.typography.bodyMedium,
                )
                Hint(m?.let { unitMgmtText(it) } ?: "Management: not known (it shares nothing about it)")
            }
            if (onManageOnServer != null) TextButton(onClick = onManageOnServer) { Text(MANAGE_ON_SERVER) }
        }
    }
}

/** The RC32's status, the parts worth reading here. */
@Composable
private fun Rc32StatusLines(st: Rc32Status) {
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            InfoLine("Name", st.hostname)
            InfoLine("Board", st.board)
            InfoLine("Firmware", st.fw)
            InfoLine("Up for", formatUptime(st.uptimeS))
            st.mgmt?.let { m -> InfoLine("Management", rc32MgmtText(m)) }
            val h = st.halow
            InfoLine(
                "HaLow",
                if (h.mode == "off") "off" else listOfNotNull(
                    halowModeName(h.mode),
                    h.ssid.takeIf { it.isNotBlank() }?.let { "\"$it\"" },
                    if (h.connected) "connected" else if (h.started) "not connected" else "not started",
                    h.rssi?.let { "$it dBm" },
                    h.channel?.let { c -> "channel $c" + (h.bw?.let { " / $it MHz" } ?: "") },
                    h.stations.takeIf { it > 0 }?.let { "$it station${if (it == 1) "" else "s"}" },
                    h.peers.takeIf { it > 0 }?.let { "$it peer${if (it == 1) "" else "s"}" },
                ).joinToString(" · "),
            )
            if (st.uplinks.isNotEmpty()) InfoLine(
                "Uplinks",
                st.uplinks.joinToString(", ") { u -> u.iface + " " + u.state.lowercase() + if (u.active) " (in use)" else "" },
            ) else if (st.wanIface.isNotBlank()) InfoLine("Uplink", st.wanIface)
            val w = st.wifi
            InfoLine(
                "2.4 GHz Wi-Fi",
                if (w.mode == "off") "off" else listOfNotNull(
                    wifiModeName(w.mode),
                    w.apSsid.takeIf { it.isNotBlank() && (w.mode == "ap" || w.mode == "apsta") }?.let { "\"$it\"" },
                    w.apClients.takeIf { it > 0 }?.let { "$it device${if (it == 1) "" else "s"}" },
                    w.staSsid.takeIf { it.isNotBlank() && (w.mode == "sta" || w.mode == "apsta") }
                        ?.let { "client of \"$it\"" + if (w.staConnected) "" else " (not connected)" },
                ).joinToString(" · "),
            )
        }
    }
}

@Composable
private fun InfoLine(label: String, value: String) {
    if (value.isBlank()) return
    Row {
        Text(label, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.widthIn(min = 100.dp).width(110.dp))
        Text(value, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
    }
}

private fun halowModeName(mode: String) = when (mode) {
    "off" -> "Off"
    "ap" -> "Access point"
    "sta" -> "Station"
    "mesh_gw" -> "Mesh gateway"
    "mesh_point" -> "Mesh point"
    else -> mode
}

private fun wifiModeName(mode: String) = when (mode) {
    "off" -> "Off"
    "ap" -> "Access point"
    "sta" -> "Client"
    "apsta" -> "Access point and client"
    else -> mode
}

/** The settings Manage RC32 edits. No USB mode: see [Rc32Settings]. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Rc32SettingsForm(
    form: Rc32Settings,
    onChange: (Rc32Settings) -> Unit,
    halowModes: List<String>,
    /** Regions this board may use; null = any (typed). */
    regions: List<String>?,
    adminPass: String,
    adminConfirm: String,
    onAdminPass: (String) -> Unit,
    onAdminConfirm: (String) -> Unit,
) {
    OutlinedTextField(form.hostname, { onChange(form.copy(hostname = it.trim())) }, label = { Text("Name (sys.hostname)") }, singleLine = true,
        supportingText = { Text("Letters, digits and '-'. Its devices find it as <name>.lan.") }, modifier = Modifier.fillMaxWidth())

    Text("HaLow", style = MaterialTheme.typography.bodyLarge)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        (halowModes + listOf(form.halowMode)).distinct().forEach { m ->
            FilterChip(selected = form.halowMode == m, onClick = { onChange(form.copy(halowMode = m)) }, label = { Text(halowModeName(m)) })
        }
    }
    if (form.halowMode != "off") {
        OutlinedTextField(form.halowSsid, { onChange(form.copy(halowSsid = it)) },
            label = { Text(if (form.halowMode.startsWith("mesh")) "Mesh ID" else "HaLow network name (SSID)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
        if (form.masked) {
            // HaLowRouter 1.9 never shows a password back: an empty field keeps it, an open network is its own switch.
            SwitchRow("Open network (no password)", "Anyone in range can join it.", form.halowOpen, note = if (form.halowOpen) "Anyone in range can join it." else null) { onChange(form.copy(halowOpen = it)) }
            if (!form.halowOpen) OutlinedTextField(form.halowPass, { onChange(form.copy(halowPass = it)) }, label = { Text("HaLow password") }, singleLine = true,
                visualTransformation = PasswordVisualTransformation(), supportingText = { Text(maskedPassHint(form.halowPassSet)) }, modifier = Modifier.fillMaxWidth())
        } else OutlinedTextField(form.halowPass, { onChange(form.copy(halowPass = it)) }, label = { Text("HaLow password") }, singleLine = true,
            visualTransformation = PasswordVisualTransformation(), supportingText = { Text("Empty = open network.") }, modifier = Modifier.fillMaxWidth())
        if (regions != null && regions.isNotEmpty()) {
            Text("Region", style = MaterialTheme.typography.bodyMedium)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                (regions + listOf(form.region)).filter { it.isNotBlank() }.distinct().forEach { r ->
                    FilterChip(selected = form.region == r, onClick = { onChange(form.copy(region = r)) }, label = { Text(r) })
                }
            }
        } else OutlinedTextField(form.region, { onChange(form.copy(region = it.trim().uppercase().take(2))) }, label = { Text("Region (US, EU, AU...)") },
            singleLine = true, supportingText = { Text("Must be legal where you are. Changing it may need another channel (web UI).") }, modifier = Modifier.fillMaxWidth())
    }

    Text("2.4 GHz Wi-Fi", style = MaterialTheme.typography.bodyLarge)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        listOf("off", "ap", "sta", "apsta").forEach { m ->
            FilterChip(selected = form.wifiMode == m, onClick = { onChange(form.copy(wifiMode = m)) }, label = { Text(wifiModeName(m)) })
        }
    }
    if (form.wifiMode == "ap" || form.wifiMode == "apsta") {
        OutlinedTextField(form.apSsid, { onChange(form.copy(apSsid = it)) }, label = { Text("Access point name (SSID)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
        if (form.masked) {
            SwitchRow("Open network (no password)", "Anyone nearby can join it.", form.apOpen, note = if (form.apOpen) "Anyone nearby can join it." else null) { onChange(form.copy(apOpen = it)) }
            if (!form.apOpen) OutlinedTextField(form.apPass, { onChange(form.copy(apPass = it)) }, label = { Text("Access point password") }, singleLine = true,
                visualTransformation = PasswordVisualTransformation(), supportingText = { Text(maskedPassHint(form.apPassSet)) }, modifier = Modifier.fillMaxWidth())
        } else OutlinedTextField(form.apPass, { onChange(form.copy(apPass = it)) }, label = { Text("Access point password") }, singleLine = true,
            visualTransformation = PasswordVisualTransformation(), supportingText = { Text("8-63 characters; empty = open network.") }, modifier = Modifier.fillMaxWidth())
    }
    if (form.wifiMode == "sta" || form.wifiMode == "apsta") Hint("The network it joins as a client is set in the full web UI.")

    SettingLabel("Admin password", "SegAP keeps the new password and signs in with it once the RC32 has restarted.")
    OutlinedTextField(adminPass, onAdminPass, label = { Text("New admin password") }, singleLine = true,
        visualTransformation = PasswordVisualTransformation(), supportingText = { Text("4-63 characters. Empty = keep the current one.") },
        modifier = Modifier.fillMaxWidth())
    if (adminPass.isNotEmpty()) OutlinedTextField(adminConfirm, onAdminConfirm, label = { Text("New admin password again") }, singleLine = true,
        visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
}

@Composable
private fun Hint(text: String, error: Boolean = false) {
    Text(
        text,
        style = MaterialTheme.typography.bodySmall,
        color = if (error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
    )
}
