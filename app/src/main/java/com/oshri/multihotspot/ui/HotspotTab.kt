package com.oshri.multihotspot.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuAnchorType
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.engine.EngineMode
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.HotspotProfile
import com.oshri.multihotspot.model.Mac
import com.oshri.multihotspot.model.MacMode
import com.oshri.multihotspot.model.ProfileEdit
import com.oshri.multihotspot.model.Validation
import com.oshri.multihotspot.model.WifiMode
import kotlinx.coroutines.launch
import org.json.JSONObject
import kotlin.math.roundToInt

/** One of [choices] as a drop-down list. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun <T> ChoiceDropdown(label: String, choices: List<Pair<T, String>>, selected: T, onSelect: (T) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    ExposedDropdownMenuBox(expanded = expanded, onExpandedChange = { expanded = it }) {
        OutlinedTextField(
            value = choices.firstOrNull { it.first == selected }?.second ?: "$selected",
            onValueChange = {}, readOnly = true, singleLine = true, label = { Text(label) },
            trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = expanded) },
            modifier = Modifier.menuAnchor(MenuAnchorType.PrimaryNotEditable).fillMaxWidth(),
        )
        ExposedDropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            choices.forEach { (value, text) ->
                DropdownMenuItem(text = { Text(text) }, onClick = { expanded = false; onSelect(value) })
            }
        }
    }
}

/** Keeps the editor across tab switches and screen rotation. */
private val EditSaver = Saver<ProfileEdit, String>(
    save = {
        JSONObject().put("draft", ConfigStore.profileToJson(it.draft)).put("base", ConfigStore.profileToJson(it.base))
            .put("inUse", it.lastInUse).toString()
    },
    restore = {
        runCatching {
            val o = JSONObject(it)
            ProfileEdit(
                ConfigStore.profileFromJson(o.getJSONObject("draft")), ConfigStore.profileFromJson(o.getJSONObject("base")),
                o.getString("inUse"),
            )
        }.getOrNull()
    },
)

/**
 * Tab 2: the hotspot profiles' settings (Wi-Fi name, channel, radio, engine). The chips at the top only choose
 * which profile is edited here; the profile in use (the one the hotspot runs) is chosen in the Status tab or the
 * widget. Edits are kept until Save or Discard. At the bottom, app-wide extras: the widget and the management server
 * ([onOpenManagement] opens its screen).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun HotspotTab(padding: PaddingValues, onOpenManagement: () -> Unit = {}) {
    val config by HotspotController.config.collectAsStateWithLifecycle()
    val status by HotspotController.status.collectAsStateWithLifecycle()
    val owner by HotspotController.owner.collectAsStateWithLifecycle()
    val busy by HotspotController.busy.collectAsStateWithLifecycle()
    // Read so the greyed-out options follow root / Shizuku becoming (un)available.
    HotspotController.backend.collectAsStateWithLifecycle().value
    HotspotController.rootAvailable.collectAsStateWithLifecycle().value
    HotspotController.shizukuState.collectAsStateWithLifecycle().value
    val snackbar = LocalSnackbar.current
    val scope = rememberCoroutineScope()
    val running = status.state == EngineState.RUNNING
    val inUse = config.profiles.firstOrNull { it.id == config.activeProfile } ?: config.profiles.first()

    // The profile being edited and the user's edits; kept across tab switches, so checked against the saved
    // config before use (a profile put in use elsewhere meanwhile must not show up as "unsaved changes").
    var stored by rememberSaveable(stateSaver = EditSaver) { mutableStateOf(ProfileEdit.start(inUse, config.activeProfile)) }
    val editor = stored.reconciled(config)
    if (editor != stored) stored = editor
    var errors by rememberSaveable { mutableStateOf<List<String>>(emptyList()) }
    val draft = editor.draft
    val base = editor.base
    val dirty = editor.dirty
    val saved = config.profiles.firstOrNull { it.id == draft.id }

    fun load(p: HotspotProfile) { stored = ProfileEdit.start(p, config.activeProfile); errors = emptyList() }
    val editingInUse = draft.id == config.activeProfile
    val profileName = (saved ?: draft).name

    val engineMode = draft.engineMode ?: EngineMode.AUTO
    // What the edited profile's engine can do (it may not be the one running now).
    val caps = HotspotController.capabilitiesFor(engineMode, status)
    val shizuku = when (engineMode) {
        EngineMode.SHIZUKU -> true
        EngineMode.ROOT -> false
        EngineMode.AUTO -> caps.radioDetails.not()
    }
    fun edit(f: HotspotProfile.() -> HotspotProfile) { stored = stored.copy(draft = stored.draft.f()) }

    fun save() {
        val e = mutableListOf<String>()
        Validation.ssid(draft.ssid)?.let { e += it }
        if (draft.iface == "wlan0" && draft.wifiMode != WifiMode.OFF) e += "Using wlan0 for the hotspot requires turning the phone's Wi-Fi off"
        errors = e
        if (e.isNotEmpty()) return
        val moves = editingInUse && running && draft.engineMode != base.engineMode && HotspotController.movesEngine(owner, draft.engineMode)
        val err = HotspotController.saveProfile(draft)
        // What's saved now is the new starting point of the edits.
        if (err == null) HotspotController.config.value.let { c ->
            c.profiles.firstOrNull { it.id == draft.id }?.let { stored = ProfileEdit.start(it, c.activeProfile) }
        }
        val msg = when {
            err != null -> err
            !editingInUse -> "\"$profileName\" saved. It's used once you choose it in the Status tab or the widget."
            moves -> "\"$profileName\" saved - the hotspot restarts on its engine"
            else -> savedMessage("Hotspot settings saved", status.state)
        }
        scope.launch { snackbar.showSnackbar(msg) }
    }

    Column(Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding).imePadding()) {
        Column(
            Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            ProfileSection(
                config, editing = draft.id, dirty = dirty, busy = busy != null,
                onEdit = { p -> load(p) },
            )

            if (errors.isNotEmpty()) MessageCard("Please fix", errors.joinToString("\n") { "• $it" }, error = true)

            OutlinedTextField(
                value = draft.ssid, onValueChange = { v -> edit { copy(ssid = v) } }, label = { Text("Wi-Fi name (SSID)") }, singleLine = true,
                supportingText = { Text("${draft.ssid.toByteArray().size}/32 bytes · shared by all networks") }, modifier = Modifier.fillMaxWidth(),
            )
            SwitchRow("Hidden network", "Don't broadcast the name; devices must type it in.", draft.hidden) { v -> edit { copy(hidden = v) } }

            // Only the phone's own hotspot (Shizuku) can use 5 GHz: SegAP's access point (root) is 2.4 GHz only (5 GHz was refused when tested).
            // Also while 5 GHz is chosen but not offered (any more): it must stay possible to switch back.
            if (shizuku && (caps.band5GHz || draft.band5)) {
                SectionLabel("Band")
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    FilterChip(selected = !draft.band5, onClick = { edit { copy(band5 = false) } }, label = { Text("2.4 GHz") })
                    FilterChip(selected = draft.band5, onClick = { edit { copy(band5 = true) } }, label = { Text("5 GHz") })
                }
            }
            if (shizuku && draft.band5) {
                SectionLabel("Channel (5 GHz)")
                Text(
                    if (!caps.band5GHz) "This phone's hotspot doesn't offer 5 GHz right now; it will use 2.4 GHz."
                    else "5 GHz is faster but reaches less far, and some older devices can't see it. While the phone itself is " +
                        "on Wi-Fi, it may have to use that Wi-Fi's channel or fall back to 2.4 GHz.",
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    FilterChip(selected = draft.channel5 == 0, onClick = { edit { copy(channel5 = 0) } }, label = { Text("Auto") })
                    caps.channels5.filter { it in HotspotConfig.CHANNELS_5GHZ }.forEach { ch ->
                        FilterChip(selected = ch == draft.channel5, onClick = { edit { copy(channel5 = ch) } }, label = { Text("$ch") })
                    }
                }
            } else {
                SectionLabel("Channel (2.4 GHz)")
                Text(
                    (if (draft.channel == 0) "Auto: a quiet channel is picked each time the hotspot starts. "
                    else "Channel ${draft.channel} · ${channelFrequency(draft.channel)} MHz. 1, 6 and 11 don't overlap each other. ") +
                        when {
                            !shizuku -> "SegAP's own access point uses 2.4 GHz (5 GHz was refused when tested); the Shizuku engine can run the phone's own hotspot on 5 GHz where the phone allows it."
                            caps.band5GHz -> ""
                            status.phoneHotspot == null -> ""
                            else -> "This phone's hotspot doesn't offer 5 GHz here."
                        },
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                ChoiceDropdown(
                    label = "Channel",
                    choices = listOf(0 to "Auto") + HotspotConfig.CHANNELS_24GHZ.map { it to "$it" },
                    selected = draft.channel,
                ) { ch -> edit { copy(channel = ch) } }
            }

            Gated(caps.radioDetails) {
                SectionLabel("Channel width")
                ChoiceDropdown(
                    label = "Channel width (2.4 GHz)",
                    choices = listOf(null to "As the radio is set", false to "20 MHz", true to "40 MHz"),
                    selected = if (draft.keepWidth24) null else draft.bandwidth40,
                ) { w -> edit { copy(bandwidth40 = w == true, keepWidth24 = w == null) } }
                Text(
                    if (draft.keepWidth24) "The phone's usual width: 20 MHz."
                    else if (draft.bandwidth40) "Up to twice as fast, but the 2.4 GHz band has room for only one such channel. Wi-Fi's " +
                        "rules allow 40 MHz only when no neighbouring network overlaps it - otherwise the hotspot uses 20 MHz. " +
                        "The Status tab shows the width actually in use."
                    else "20 MHz: the most reliable choice on the crowded 2.4 GHz band.",
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                SectionLabel("Transmit power")
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    FilterChip(selected = draft.txPower == 0, onClick = { edit { copy(txPower = 0) } }, label = { Text("Maximum") })
                    HotspotConfig.TX_POWERS.forEach { p ->
                        FilterChip(selected = draft.txPower == p, onClick = { edit { copy(txPower = p) } }, label = { Text("$p dBm") })
                    }
                }
                Text(
                    "Lower power: shorter range (devices further away drop off), less interference with neighbours, a little " +
                        "less battery. It is a limit for the whole Wi-Fi radio - the phone's own Wi-Fi connection too - while " +
                        "the hotspot runs, and never goes above the legal maximum.",
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            Gated(caps.maxClients, phoneReason(rootHas = true)) {
                SectionLabel("Max devices: ${draft.maxClients}")
                Slider(
                    value = draft.maxClients.toFloat(), onValueChange = { v -> edit { copy(maxClients = v.roundToInt()) } }, enabled = caps.maxClients,
                    valueRange = 1f..Validation.MAX_CLIENTS.toFloat(), steps = Validation.MAX_CLIENTS - 2,
                )
            }

            Gated(caps.radioDetails) {
                SectionLabel("Phone's own Wi-Fi while the hotspot runs")
                RadioRow("Keep as is", "If the phone is on Wi-Fi, the hotspot shares that connection (repeater). Otherwise mobile data.",
                    draft.wifiMode == WifiMode.KEEP) { edit { copy(wifiMode = WifiMode.KEEP) } }
                RadioRow("Turn Wi-Fi off", "Always share mobile data. Wi-Fi is turned back on when the hotspot stops.",
                    draft.wifiMode == WifiMode.OFF) { edit { copy(wifiMode = WifiMode.OFF) } }
            }

            Gated(caps.firewall) {
                SectionLabel("Isolation")
                SwitchRow(
                    "Strict isolation (recommended)",
                    "On: all traffic between devices passes through the phone's firewall, so networks stay separated. " +
                        "Off: ALL devices on ALL passwords, guests included, can reach each other directly over Wi-Fi " +
                        "(needed for casting / device discovery). Per-network isolation is then not enforced.",
                    draft.strictIsolation,
                ) { v -> edit { copy(strictIsolation = v) } }
            }

            Gated(caps.radioDetails) {
                SectionLabel("Advanced")
                Text("Access point MAC address (BSSID)", style = MaterialTheme.typography.bodyLarge)
                RadioRow(
                    "Random",
                    "A made-up address SegAP keeps, so the phone's real one isn't broadcast.",
                    draft.macMode == MacMode.RANDOM,
                ) { edit { copy(macMode = MacMode.RANDOM) } }
                if (draft.macMode == MacMode.RANDOM) {
                    Text(draft.bssid, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.padding(start = 48.dp))
                    OutlinedButton(onClick = { edit { copy(bssid = Mac.randomLocal()) } }, modifier = Modifier.padding(start = 48.dp)) {
                        Text("New random address")
                    }
                }
                RadioRow(
                    "Hardware",
                    "The address the Wi-Fi chip itself gives the hotspot (not the phone's own Wi-Fi MAC, which would confuse the driver). SegAP learns it at the first start after the phone restarts.",
                    draft.macMode == MacMode.HARDWARE,
                ) { edit { copy(macMode = MacMode.HARDWARE) } }
                Text(
                    "Devices remember a network by name, so they rejoin after a change; fixed IPs and blocks are per device " +
                        "and not affected.",
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text("Radio interface", style = MaterialTheme.typography.bodyLarge)
                RadioRow("swlan0 (recommended)", "Works alongside the phone's own Wi-Fi connection.", draft.iface == "swlan0") {
                    // wlan0 forced "Turn Wi-Fi off"; coming back, the phone may keep its Wi-Fi again.
                    edit { copy(wifiMode = if (iface == "wlan0") WifiMode.KEEP else wifiMode, iface = "swlan0") }
                }
                RadioRow(
                    "wlan0 (not recommended)",
                    "Uses the phone's own Wi-Fi interface, so the phone's Wi-Fi is off meanwhile. When the hotspot stops, " +
                        "SegAP switches the interface back to normal Wi-Fi.",
                    draft.iface == "wlan0",
                ) { edit { copy(iface = "wlan0", wifiMode = WifiMode.OFF) } }
            }

            EngineSection(engineMode, profileName, inUse = editingInUse) { m -> edit { copy(engineMode = m) } }

            Text(
                if (editingInUse) "\"$profileName\" is the profile in use: saved settings take effect when you tap Apply changes (or at the next start)."
                else "\"$profileName\" isn't in use: saving changes nothing now. Choose the profile in use in the Status tab or the widget.",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            WidgetSection()
            MgmtSection(onOpenManagement)
            Spacer(Modifier.height(16.dp))
        }
        // Sticky, so Save is reachable without scrolling to the end.
        if (dirty) Surface(tonalElevation = 3.dp) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text("Unsaved changes to \"$profileName\"", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                TextButton(onClick = { stored = stored.copy(draft = stored.base); errors = emptyList() }) { Text("Discard") }
                Button(onClick = { save() }) { Text("Save") }
            }
        }
    }
}

@Composable
private fun RadioRow(title: String, subtitle: String, selected: Boolean, onSelect: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().selectable(selected = selected, onClick = onSelect).padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = selected, onClick = onSelect)
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}
