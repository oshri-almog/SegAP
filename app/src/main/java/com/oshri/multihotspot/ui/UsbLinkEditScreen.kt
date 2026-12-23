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
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Router
import androidx.compose.material.icons.filled.Usb
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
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
import androidx.compose.material3.RadioButton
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.rc32.Rc32Api
import com.oshri.multihotspot.rc32.Rc32Error
import com.oshri.multihotspot.rc32.Rc32Manager
import com.oshri.multihotspot.rc32.Rc32Status
import com.oshri.multihotspot.rc32.Rc32Store
import com.oshri.multihotspot.rc32.UsbOps
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.net.Inet4Address
import java.net.NetworkInterface

/**
 * Editor of USB link [id] (over the tabs, like [GroupEditScreen]). Saving applies at once: links never wait for
 * Apply, the hotspot doesn't restart for them. The direction is not saved with the rest: changing it changes the
 * RC32's USB mode too (it restarts), right away, as its own step. [onManage] opens Manage RC32.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun UsbLinkEditScreen(id: String, onDone: () -> Unit, onManage: () -> Unit) {
    val config by HotspotController.config.collectAsStateWithLifecycle()
    val usb by HotspotController.usb.collectAsStateWithLifecycle()
    val usbAvailable by HotspotController.usbAvailable.collectAsStateWithLifecycle()
    val switchingAll by HotspotController.usbSwitching.collectAsStateWithLifecycle()
    val status by HotspotController.status.collectAsStateWithLifecycle()
    val rc32States by Rc32Manager.states.collectAsStateWithLifecycle()
    val showMessage = LocalShowMessage.current
    val scope = rememberCoroutineScope()
    val context = LocalContext.current

    val original = remember { config.usbLink(id) }
    if (original == null) {
        LaunchedEffect(Unit) { onDone() }
        return
    }
    // The direction is the saved one (it changes on its own, see above); everything else is this screen's.
    val saved = config.usbLink(id) ?: original
    val serial = original.serial

    var name by remember { mutableStateOf(original.name) }
    var gateway by remember { mutableStateOf(original.gateway) }
    var prefix by remember { mutableStateOf(original.prefix.toString()) }
    var peerIp by remember { mutableStateOf(original.peerIp) }
    var dns1 by remember { mutableStateOf(original.dns1) }
    var dns2 by remember { mutableStateOf(original.dns2) }
    var internet by remember { mutableStateOf(original.internet) }
    var tailscale by remember { mutableStateOf(original.tailscale) }
    var reach by remember { mutableStateOf(original.canReach.toSet()) }
    var subnets by remember { mutableStateOf(original.remoteSubnets) }
    var newSubnet by remember { mutableStateOf("") }
    var internetSource by remember { mutableStateOf(original.internetSource) }
    var otherApps by remember { mutableStateOf(original.otherAppsMayReach) }
    // Which Wi-Fi networks may reach this link's side: saved in the networks' own access lists.
    var reachIn by remember { mutableStateOf(config.groups.filter { id in it.canReach }.map { it.id }.toSet()) }
    val login = remember { Rc32Manager.logins.get(serial) }
    var loginUser by remember { mutableStateOf(login.user) }
    var loginPass by remember { mutableStateOf(login.pass) }
    // Typed in here: only then does Save write the login. Manage RC32 (opened from here, this screen stays below)
    // or a poll may change the saved one meanwhile (a new password confirmed, a reset over USB): an untouched field
    // must never write the old one back.
    var loginEdited by remember { mutableStateOf(false) }
    var showPass by remember { mutableStateOf(false) }
    var testResult by remember { mutableStateOf<String?>(null) }
    var testing by remember { mutableStateOf(false) }
    var errors by remember { mutableStateOf<List<String>>(emptyList()) }
    var confirmDelete by remember { mutableStateOf(false) }
    var askDirection by remember { mutableStateOf<UsbLinkMode?>(null) }
    var directionError by remember { mutableStateOf<String?>(null) }
    var fillMessage by remember { mutableStateOf<String?>(null) }
    // Something that lets more in while the RC32 still has its factory password: asked first (see below).
    var confirmRisk by remember { mutableStateOf<(() -> Unit)?>(null) }
    // Managed HaLow network: the state asked for, what the RC32's config says about it (read over USB), and an error.
    var askManaged by remember { mutableStateOf<Boolean?>(null) }
    var managedPlan by remember { mutableStateOf<Result<UsbOps.ManagedHalowPlan>?>(null) }
    var managedError by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(askManaged) {
        val on = askManaged ?: return@LaunchedEffect
        managedPlan = null
        managedPlan = HotspotController.checkManagedHalow(id, on)
    }

    val switching = switchingAll[id]
    val plugged = usb?.device(serial) != null
    val manageable = usbAvailable && usbLinkManageable(saved, usb)

    // The RC32's own view, over its console: its USB mode now (works in every mode, without a login). Again after
    // an operation on it ends: it restarted.
    var rc32 by remember { mutableStateOf<Result<Rc32Status>?>(null) }
    LaunchedEffect(usbAvailable, plugged, switching == null) {
        if (!usbAvailable || !plugged || switching != null) return@LaunchedEffect
        rc32 = HotspotController.readRc32Status(serial)
    }
    val rc32Status = rc32?.getOrNull() ?: rc32States[id]?.status
    // Untouched login fields follow the saved login (a call that worked may have confirmed a new password).
    LaunchedEffect(rc32States[id]?.lastOk, rc32States[id]?.wrongPassword) {
        if (loginEdited) return@LaunchedEffect
        val l = Rc32Manager.logins.get(serial)
        loginUser = l.user
        loginPass = l.pass
    }
    val defaultPass = rc32Status?.defaultPass == true

    // The phone's own networks (its Wi-Fi, mobile data...): a network behind the RC32 must not hide one of them.
    var phoneNets by remember { mutableStateOf<List<Triple<String, Long, Int>>>(emptyList()) }
    LaunchedEffect(Unit) { phoneNets = withContext(Dispatchers.IO) { phoneNetworks() } }

    fun build(): UsbLink = saved.copy(
        name = name.trim(), gateway = gateway.trim(), prefix = prefix.toIntOrNull() ?: -1, peerIp = peerIp.trim(),
        dns1 = dns1.trim(), dns2 = dns2.trim(), internet = internet, tailscale = tailscale,
        // In the order of the networks, then the links; without ones deleted meanwhile.
        canReach = (config.groups.map { it.id } + config.usbLinks.map { it.id }).filter { it in reach && it != id },
        // A subnet typed but not added yet counts too.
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
        if (problems.isNotEmpty()) { errors = problems; return }
        val now = Rc32Manager.logins.get(serial)
        if (loginEdited && (loginUser.trim() != now.user || loginPass != now.pass)) Rc32Manager.logins.set(serial, loginUser, loginPass)
        val pushed = plugged && l.enabled && l.isPhoneRouter && UsbOps.addressingChanged(saved, l)
        showMessage(if (pushed) "Saved - applied to the USB link; the RC32 restarts with its new address" else "Saved - applied to the USB link")
        onDone()
    }

    /** Runs [change] at once, or after a warning while the RC32 still has its factory password. */
    fun guarded(change: () -> Unit) { if (defaultPass) confirmRisk = change else change() }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Edit ${original.name}") },
                navigationIcon = { IconButton(onClick = onDone) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } },
                actions = {
                    IconButton(onClick = onManage, enabled = manageable) { Icon(Icons.Default.Router, contentDescription = "Manage RC32") }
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
            if (defaultPass) MessageCard("Default password", "The RC32 still uses the default password - change it in Manage RC32", error = true)

            OutlinedTextField(name, { name = it }, label = { Text("Name (only shown in this app)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
            Hint("RC32 ${UsbLink.normalizeSerial(serial)?.chunked(2)?.joinToString(":") ?: serial}" +
                (usb?.device(serial)?.fw?.let { " · firmware $it" } ?: "") + if (plugged) " · plugged in" else " · not plugged in")

            Gated(usbAvailable, HotspotController.USB_NEEDS_ROOT) {
                SectionLabel("Direction")
                val busyText = switching
                Column {
                    DirectionRow(
                        "Phone is the router (RC32 uplink)",
                        "The RC32 gets its internet from the phone, and its HaLow network with it. Needs RC32 firmware with the USB uplink mode.",
                        saved.mode == UsbLinkMode.PHONE_ROUTER, enabled = busyText == null && plugged,
                    ) { if (saved.mode != UsbLinkMode.PHONE_ROUTER) askDirection = UsbLinkMode.PHONE_ROUTER }
                    DirectionRow(
                        "RC32 is the router",
                        "The phone gets an address from the RC32's USB network, like any device of the RC32.",
                        saved.mode == UsbLinkMode.RC32_ROUTER, enabled = busyText == null && plugged,
                    ) { if (saved.mode != UsbLinkMode.RC32_ROUTER) askDirection = UsbLinkMode.RC32_ROUTER }
                }
                when {
                    busyText != null -> {
                        Text(busyText, style = MaterialTheme.typography.bodyMedium)
                        LinearProgressIndicator(Modifier.fillMaxWidth())
                    }
                    !plugged -> Hint("Plug the RC32 in to change the direction: SegAP changes the RC32 and the link together.")
                    rc32 == null -> Hint("Asking the RC32 for its USB mode...")
                    rc32Status == null -> Hint("Couldn't ask the RC32: ${rc32?.exceptionOrNull()?.message ?: "no answer"}")
                    else -> {
                        val matches = rc32Status.usbMode == rc32ModeFor(saved)
                        Hint(rc32ModeText(rc32Status.usbMode) + if (matches) "." else " - not what this link expects.", error = !matches)
                        if (!matches) OutlinedButton(onClick = {
                            scope.launch {
                                directionError = HotspotController.setUpRc32(id)
                                if (directionError != null) HotspotController.clearUsbError(id)
                            }
                        }) { Text(if (saved.isPhoneRouter) UsbAction.SET_UP.label else UsbAction.SWITCH_TO_LAN.label) }
                    }
                }
                directionError?.let { Hint(it, error = true) }

                if (saved.isPhoneRouter) {
                    SectionLabel("Addressing")
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(gateway, { gateway = it }, label = { Text("Phone's address") }, singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.weight(2f))
                        OutlinedTextField(prefix, { prefix = it.filter(Char::isDigit).take(2) }, label = { Text("Prefix /") }, singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), modifier = Modifier.weight(1f))
                    }
                    val cidr = build().networkCidr
                    if (cidr.isNotEmpty()) Hint("Subnet $cidr · mask ${Ipv4.format(Ipv4.mask(prefix.toIntOrNull()?.coerceIn(0, 32) ?: 24))}")
                    OutlinedTextField(peerIp, { peerIp = it }, label = { Text("RC32 address") }, singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.fillMaxWidth())
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(dns1, { dns1 = it }, label = { Text("DNS 1 for the RC32") }, singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.weight(1f))
                        OutlinedTextField(dns2, { dns2 = it }, label = { Text("DNS 2 (optional)") }, singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal), modifier = Modifier.weight(1f))
                    }
                    Hint("SegAP writes these into the RC32 when you save (it restarts). The phone runs no DHCP server here: the RC32's address is fixed.")

                    SectionLabel("Access")
                    SwitchRow("Internet access", "The RC32 side uses the phone's internet connection.", internet) { internet = it }
                    SwitchRow(
                        "Reach your tailnet (Tailscale app)",
                        "Devices on the RC32 side reach your tailnet (100.x) through the phone. Requires the Tailscale app on this phone to be connected.",
                        tailscale,
                    ) { tailscale = it }

                    SectionLabel("Management server")
                    SwitchRow(
                        "Managed HaLow network",
                        "The management server reaches the units on the RC32's HaLow network through this phone: NAT on that network is " +
                            "off and the phone routes it. Applies at once (the RC32 restarts); save other changes first.",
                        saved.managedHalow,
                    ) { on -> if (plugged && switching == null) { managedError = null; askManaged = on } }
                    if (!plugged) Hint("Plug the RC32 in to change it: SegAP sets the RC32 over USB.")
                    managedError?.let { Hint(it, error = true) }
                } else {
                    SectionLabel("Internet")
                    SwitchRow(
                        "Use as internet source for the hotspot",
                        "When the RC32 has internet, the hotspot's devices use it - only the internet, not the RC32's own networks. Otherwise the phone's own connection.",
                        internetSource,
                    ) { on -> if (on) guarded { internetSource = true } else internetSource = false }
                    Hint("The phone's own apps keep using the phone's connection.")
                }

                SectionLabel("Access to other networks")
                val groups = config.groups
                val links = config.usbLinks.filter { it.id != id }
                if (groups.isEmpty() && links.isEmpty()) Hint("There are no other networks.") else {
                    Hint("Devices on the RC32 side can open connections to devices in the selected networks. One-way: those can only answer.")
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        groups.forEach { g ->
                            FilterChip(
                                selected = g.id in reach,
                                onClick = { reach = if (g.id in reach) reach - g.id else reach + g.id },
                                label = { Text("${g.name} · ${g.networkCidr}") },
                            )
                        }
                        links.forEach { l ->
                            FilterChip(
                                selected = l.id in reach,
                                onClick = { reach = if (l.id in reach) reach - l.id else reach + l.id },
                                label = { Text(if (l.isPhoneRouter && l.networkCidr.isNotEmpty()) "${l.name} · ${l.networkCidr}" else l.name) },
                                leadingIcon = { Icon(Icons.Default.Usb, contentDescription = "USB link", modifier = Modifier.size(18.dp)) },
                            )
                        }
                    }
                }

                SectionLabel("Which Wi-Fi networks may reach the RC32 side")
                if (groups.isEmpty()) Hint("There are no Wi-Fi networks.") else {
                    Hint("Their devices can open connections to the RC32 and the networks behind it (its HaLow network...). One-way: the RC32 side can only answer.")
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        groups.forEach { g ->
                            FilterChip(
                                selected = g.id in reachIn,
                                onClick = {
                                    if (g.id in reachIn) reachIn = reachIn - g.id
                                    else guarded { reachIn = reachIn + g.id }
                                },
                                label = { Text(g.name) },
                            )
                        }
                    }
                    val back = links.filter { id in it.canReach }.map { it.name }
                    if (back.isNotEmpty()) Hint("Also reached from: ${back.joinToString(", ")}")
                }

                SectionLabel("Networks behind the RC32 (optional)")
                Hint(
                    "Subnets the RC32 serves itself (its HaLow or Wi-Fi network), so the phone's networks can reach them through it. " +
                        "Like 192.168.150.0/24.",
                )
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
                OutlinedButton(onClick = {
                    scope.launch {
                        val api = Rc32Manager.api(id)
                        if (api == null) { fillMessage = "The RC32 isn't reachable now"; return@launch }
                        fillMessage = try {
                            val found = api.status().lanSubnets()
                            val added = found.filter { it !in subnets }
                            subnets = subnets + added
                            when {
                                found.isEmpty() -> "The RC32 serves no other network right now."
                                added.isEmpty() -> "Already listed: ${found.joinToString(", ")}"
                                else -> "Added ${added.joinToString(", ")}"
                            }
                        } catch (e: Rc32Error) {
                            e.friendly
                        } catch (e: Exception) {
                            "Can't reach the RC32"
                        }
                    }
                }, enabled = manageable) { Text("Fill from the RC32") }
                fillMessage?.let { Hint(it) }
                val ignore = (usb?.devices?.mapNotNull { it.iface } ?: emptyList()).toSet() + setOfNotNull(status.iface.takeIf { it.isNotBlank() }, "lo")
                phoneOverlaps(build().remoteSubnets, phoneNets, ignore).forEach { Hint("$it - the phone couldn't reach both", error = true) }

                SectionLabel("The RC32's pages")
                SwitchRow(
                    "Let other apps on this phone reach the RC32",
                    "Off: only SegAP (and its built-in web page) can open the RC32's pages.",
                    otherApps,
                ) { otherApps = it }

                SectionLabel("RC32 login")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(loginUser, { loginUser = it; loginEdited = true }, label = { Text("User") }, singleLine = true, modifier = Modifier.weight(1f))
                    OutlinedTextField(
                        loginPass, { loginPass = it; loginEdited = true }, label = { Text("Password") }, singleLine = true,
                        visualTransformation = if (showPass) VisualTransformation.None else PasswordVisualTransformation(),
                        trailingIcon = {
                            IconButton(onClick = { showPass = !showPass }) {
                                Icon(if (showPass) Icons.Default.VisibilityOff else Icons.Default.Visibility, if (showPass) "Hide password" else "Show password")
                            }
                        },
                        modifier = Modifier.weight(1.4f),
                    )
                }
                Hint("SegAP signs in to the RC32 with this. Kept on this phone, apart from the settings (the factory login is admin / admin).")
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = {
                        testing = true
                        scope.launch {
                            testResult = testLogin(context.cacheDir, id, serial, loginUser, loginPass)
                            testing = false
                        }
                    }, enabled = manageable && !testing) { Text(if (testing) "Testing..." else "Test") }
                    testResult?.let { Text(it, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f)) }
                }
                if (!manageable) Hint("Test and Fill from the RC32 work while the link is up.")
            }

            HorizontalDivider(Modifier.padding(vertical = 8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { save() }) { Text("Save") }
                TextButton(onClick = onDone) { Text("Cancel") }
            }
            Hint("Saving applies at once; the hotspot keeps running.")
            Spacer(Modifier.height(32.dp))
        }
    }

    askDirection?.let { mode ->
        AlertDialog(
            onDismissRequest = { askDirection = null },
            title = { Text(if (mode == UsbLinkMode.PHONE_ROUTER) "Make the phone the RC32's router?" else "Make the RC32 the router?") },
            text = {
                Text(
                    "The RC32 restarts (about 15 s)." +
                        (if (mode == UsbLinkMode.PHONE_ROUTER) " It gets its internet from the phone, at ${build().peerIp.ifBlank { "its address" }}." else "") +
                        " Other changes on this screen aren't saved by this: save them afterwards.",
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    askDirection = null
                    directionError = null
                    scope.launch {
                        val err = HotspotController.setUsbLinkDirection(id, mode)
                        directionError = err
                        // Shown here; the card in the Networks tab needn't repeat it.
                        if (err != null) HotspotController.clearUsbError(id)
                    }
                }) { Text("Switch") }
            },
            dismissButton = { TextButton(onClick = { askDirection = null }) { Text("Cancel") } },
        )
    }

    askManaged?.let { on ->
        val plan = managedPlan
        AlertDialog(
            onDismissRequest = { askManaged = null },
            title = { Text(if (on) "Turn on the managed HaLow network?" else "Turn off the managed HaLow network?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(managedHalowIntro(on))
                    when {
                        plan == null -> {
                            Text("Asking the RC32 over USB...", style = MaterialTheme.typography.bodySmall)
                            LinearProgressIndicator(Modifier.fillMaxWidth())
                        }
                        plan.isFailure -> Hint("Couldn't ask the RC32: ${plan.exceptionOrNull()?.message ?: "no answer"}", error = true)
                        else -> {
                            val p = plan.getOrThrow()
                            p.problems.forEach { Hint(it, error = true) }
                            p.warnings.forEach { Hint(it, error = true) }
                            if (on && p.problems.isEmpty()) p.halowLan?.let { Hint("Its HaLow network $it is listed under Networks behind the RC32.") }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = plan?.getOrNull()?.problems?.isEmpty() == true,
                    onClick = {
                        askManaged = null
                        scope.launch {
                            managedError = HotspotController.setManagedHalow(id, on)
                            // Shown here; the card in the Networks tab needn't repeat it.
                            if (managedError != null) HotspotController.clearUsbError(id)
                            else subnets = HotspotController.config.value.usbLink(id)?.remoteSubnets ?: subnets
                        }
                    },
                ) { Text(if (on) "Turn on" else "Turn off") }
            },
            dismissButton = { TextButton(onClick = { askManaged = null }) { Text("Cancel") } },
        )
    }

    confirmRisk?.let { change ->
        AlertDialog(
            onDismissRequest = { confirmRisk = null },
            title = { Text("The RC32 still has its factory password") },
            text = {
                Text(
                    "Anyone who reaches the RC32 can sign in with admin / admin and change it. Change its password in " +
                        "Manage RC32 first, or go ahead anyway.",
                )
            },
            confirmButton = { TextButton(onClick = { change(); confirmRisk = null }) { Text("Go ahead") } },
            dismissButton = { TextButton(onClick = { confirmRisk = null }) { Text("Cancel") } },
        )
    }

    if (confirmDelete) AlertDialog(
        onDismissRequest = { confirmDelete = false },
        title = { Text("Delete ${original.name}?") },
        text = {
            Text(
                "SegAP stops using this RC32 and its USB link goes down now. Networks lose their access to it. " +
                    "The RC32 keeps its own settings.",
            )
        },
        confirmButton = {
            TextButton(onClick = {
                val err = HotspotController.deleteUsbLink(id)
                confirmDelete = false
                showMessage(err ?: "${original.name} deleted")
                onDone()
            }) { Text("Delete") }
        },
        dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text("Cancel") } },
    )
}

/** Tries [user] / [pass] on link [linkId]'s RC32 without saving them: a throwaway login file, deleted after. */
private suspend fun testLogin(cacheDir: File, linkId: String, serial: String, user: String, pass: String): String {
    val file = File(cacheDir, "rc32-login-test.json")
    return try {
        val store = Rc32Store(file).also { it.set(serial, user, pass) }
        val api = Rc32Api.forLink(HotspotController.usb.value?.link(linkId), serial, store) ?: return "The RC32 isn't reachable now"
        val st = api.status()
        listOfNotNull("The login works", st.hostname.takeIf { it.isNotBlank() }, "firmware ${st.fw}").joinToString(" · ")
    } catch (e: Rc32Error) {
        e.friendly
    } catch (e: Exception) {
        "Can't reach the RC32"
    } finally {
        withContext(Dispatchers.IO) { file.delete() }
    }
}

/** The phone's IPv4 networks: (interface, address, prefix) of every interface that is up. */
private fun phoneNetworks(): List<Triple<String, Long, Int>> = runCatching {
    NetworkInterface.getNetworkInterfaces()?.toList().orEmpty().filter { it.isUp }.flatMap { ni ->
        ni.interfaceAddresses.mapNotNull { a ->
            val ip = (a.address as? Inet4Address)?.hostAddress?.let { Ipv4.parse(it) } ?: return@mapNotNull null
            Triple(ni.name, ip, a.networkPrefixLength.toInt())
        }
    }
}.getOrDefault(emptyList())

@Composable
private fun DirectionRow(title: String, subtitle: String, selected: Boolean, enabled: Boolean, onSelect: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().selectable(selected = selected, enabled = enabled, onClick = onSelect).padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = selected, onClick = onSelect, enabled = enabled)
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun Hint(text: String, error: Boolean = false) {
    Text(
        text,
        style = MaterialTheme.typography.bodySmall,
        color = if (error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
    )
}
