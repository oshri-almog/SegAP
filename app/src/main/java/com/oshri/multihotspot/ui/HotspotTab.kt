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
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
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
                supportingText = { Text("${draft.ssid.toByteArray().size}/32 bytes") }, modifier = Modifier.fillMaxWidth(),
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
                SectionLabel(
                    "Channel (5 GHz)",
                    "5 GHz is faster but reaches less far, and some older devices can't see it. While the phone itself is " +
                        "on Wi-Fi, it may have to use that Wi-Fi's channel or fall back to 2.4 GHz.",
                )
                ChoiceDropdown(
                    label = "Channel",
                    choices = listOf(0 to "Auto") + caps.channels5.filter { it in HotspotConfig.CHANNELS_5GHZ }.map { it to "$it" },
                    selected = draft.channel5,
                ) { ch -> edit { copy(channel5 = ch) } }
                if (!caps.band5GHz) Text(
                    "This phone's hotspot doesn't offer 5 GHz right now; it will use 2.4 GHz.",
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                SectionLabel(
                    "Channel (2.4 GHz)",
                    "Auto picks a quiet channel each time the hotspot starts. Channels 1, 6 and 11 don't overlap each other." +
                        when {
                            !shizuku -> "\n\nSegAP's own access point uses 2.4 GHz (5 GHz was refused when tested); the Shizuku engine can run " +
                                "the phone's own hotspot on 5 GHz where the phone allows it."
                            caps.band5GHz || status.phoneHotspot == null -> ""
                            else -> "\n\nThis phone's hotspot doesn't offer 5 GHz here."
                        },
                )
                ChoiceDropdown(
                    label = "Channel",
                    choices = listOf(0 to "Auto") + HotspotConfig.CHANNELS_24GHZ.map { it to "$it · ${channelFrequency(it)} MHz" },
                    selected = draft.channel,
                ) { ch -> edit { copy(channel = ch) } }
            }

            Gated(caps.radioDetails) {
                SectionLabel(
                    "Channel width",
                    "20 MHz: the most reliable choice on the crowded 2.4 GHz band.\n\n" +
                        "40 MHz: up to twice as fast, but the band has room for only one such channel. Wi-Fi's rules allow it only " +
                        "when no neighbouring network overlaps it - otherwise the hotspot uses 20 MHz. The Status tab shows the " +
                        "width actually in use.\n\nAs the radio is set: the phone's usual width, 20 MHz.",
                )
                ChoiceDropdown(
                    label = "Channel width (2.4 GHz)",
                    choices = listOf(null to "As the radio is set", false to "20 MHz", true to "40 MHz"),
                    selected = if (draft.keepWidth24) null else draft.bandwidth40,
                ) { w -> edit { copy(bandwidth40 = w == true, keepWidth24 = w == null) } }

                SectionLabel(
                    "Transmit power",
                    "Lower power: shorter range (devices further away drop off), less interference with neighbours, a little " +
                        "less battery. It is a limit for the whole Wi-Fi radio - the phone's own Wi-Fi connection too - while " +
                        "the hotspot runs, and never goes above the legal maximum.",
                )
                ChoiceDropdown(
                    label = "Power",
                    choices = listOf(0 to "Maximum") + HotspotConfig.TX_POWERS.map { it to "$it dBm" },
                    selected = draft.txPower,
                ) { p -> edit { copy(txPower = p) } }
            }

            Gated(caps.maxClients, phoneReason(rootHas = true)) {
                SectionLabel("Max devices: ${draft.maxClients}")
                Slider(
                    value = draft.maxClients.toFloat(), onValueChange = { v -> edit { copy(maxClients = v.roundToInt()) } }, enabled = caps.maxClients,
                    valueRange = 1f..Validation.MAX_CLIENTS.toFloat(), steps = Validation.MAX_CLIENTS - 2,
                )
            }

            Gated(caps.radioDetails) {
                SectionLabel(
                    "Phone's own Wi-Fi while the hotspot runs",
                    "Keep as is: if the phone is on Wi-Fi, the hotspot shares that connection (repeater). Otherwise mobile data.\n\n" +
                        "Turn Wi-Fi off: always share mobile data. Wi-Fi is turned back on when the hotspot stops.",
                )
                OptionRow("Keep as is", draft.wifiMode == WifiMode.KEEP) { edit { copy(wifiMode = WifiMode.KEEP) } }
                OptionRow("Turn Wi-Fi off", draft.wifiMode == WifiMode.OFF) { edit { copy(wifiMode = WifiMode.OFF) } }
            }

            Gated(caps.firewall) {
                SectionLabel("Isolation")
                SwitchRow(
                    "Strict isolation (recommended)",
                    "On: all traffic between devices passes through the phone's firewall, so networks stay separated. " +
                        "Off: ALL devices on ALL passwords, guests included, can reach each other directly over Wi-Fi " +
                        "(needed for casting / device discovery). Per-network isolation is then not enforced.",
                    draft.strictIsolation,
                    note = if (draft.strictIsolation) null else "Off: all devices on all passwords, guests included, can reach each other.",
                ) { v -> edit { copy(strictIsolation = v) } }
            }

            Gated(caps.radioDetails) {
                SectionLabel("Advanced")
                SettingLabel(
                    "Access point MAC address (BSSID)",
                    "Random: a made-up address SegAP keeps, so the phone's real one isn't broadcast.\n\n" +
                        "Hardware: the address the Wi-Fi chip itself gives the hotspot (not the phone's own Wi-Fi MAC, which would " +
                        "confuse the driver). SegAP learns it at the first start after the phone restarts.\n\n" +
                        "Devices remember a network by name, so they rejoin after a change; fixed IPs and blocks are per device " +
                        "and not affected.",
                )
                OptionRow("Random", draft.macMode == MacMode.RANDOM) { edit { copy(macMode = MacMode.RANDOM) } }
                if (draft.macMode == MacMode.RANDOM) {
                    Text(draft.bssid, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.padding(start = 48.dp))
                    OutlinedButton(onClick = { edit { copy(bssid = Mac.randomLocal()) } }, modifier = Modifier.padding(start = 48.dp)) {
                        Text("New random address")
                    }
                }
                OptionRow("Hardware", draft.macMode == MacMode.HARDWARE) { edit { copy(macMode = MacMode.HARDWARE) } }
                SettingLabel(
                    "Radio interface",
                    "swlan0 works alongside the phone's own Wi-Fi connection.\n\n" +
                        "wlan0 is the phone's own Wi-Fi interface, so the phone's Wi-Fi is off meanwhile. When the hotspot stops, " +
                        "SegAP switches the interface back to normal Wi-Fi.",
                )
                OptionRow("swlan0 (recommended)", draft.iface == "swlan0") {
                    // wlan0 forced "Turn Wi-Fi off"; coming back, the phone may keep its Wi-Fi again.
                    edit { copy(wifiMode = if (iface == "wlan0") WifiMode.KEEP else wifiMode, iface = "swlan0") }
                }
                OptionRow("wlan0 (not recommended)", draft.iface == "wlan0") { edit { copy(iface = "wlan0", wifiMode = WifiMode.OFF) } }
            }

            EngineSection(engineMode, profileName, inUse = editingInUse) { m -> edit { copy(engineMode = m) } }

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
