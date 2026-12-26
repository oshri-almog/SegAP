package com.oshri.multihotspot.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuAnchorType
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.engine.EngineMode
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.HotspotProfile
import kotlinx.coroutines.launch

/**
 * "Wi-Fi name · channel 6 · Shizuku": what a profile runs, in one line (Status drop-down, widget list). The band and
 * channel are the ones its engine uses: 5 GHz is the phone's own hotspot only (Shizuku); SegAP's own access point
 * (root) always runs the 2.4 GHz channel. [rootAvailable]: decides what Automatic means.
 */
fun HotspotProfile.summary(rootAvailable: Boolean?): String {
    val onRoot = when (engineMode) {
        EngineMode.ROOT -> true
        EngineMode.SHIZUKU -> false
        else -> rootAvailable == true
    }
    val radio = if (band5 && !onRoot) "channel ${if (channel5 == 0) "auto" else channel5} (5 GHz)" else "channel ${if (channel == 0) "auto" else channel}"
    return "$ssid · $radio" + when (engineMode) {
        EngineMode.ROOT -> " · root"
        EngineMode.SHIZUKU -> " · Shizuku"
        else -> ""
    }
}

/**
 * Status tab: the hotspot profile in use, as a drop-down. Picking another applies it at once - a running hotspot
 * restarts with it (on another engine if the profile uses one).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProfileDropdown(modifier: Modifier = Modifier) {
    val config by HotspotController.config.collectAsStateWithLifecycle()
    val status by HotspotController.status.collectAsStateWithLifecycle()
    val busy by HotspotController.busy.collectAsStateWithLifecycle()
    val root by HotspotController.rootAvailable.collectAsStateWithLifecycle()
    val snackbar = LocalSnackbar.current
    val scope = rememberCoroutineScope()
    var expanded by remember { mutableStateOf(false) }
    val active = config.profiles.firstOrNull { it.id == config.activeProfile }

    ExposedDropdownMenuBox(
        expanded = expanded,
        onExpandedChange = { expanded = it && busy == null },
        modifier = modifier,
    ) {
        OutlinedTextField(
            value = active?.name ?: "",
            onValueChange = {},
            readOnly = true,
            enabled = busy == null,
            singleLine = true,
            label = { Text("Hotspot profile") },
            supportingText = { active?.let { Text(it.summary(root)) } },
            trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded = expanded) },
            modifier = Modifier.menuAnchor(MenuAnchorType.PrimaryNotEditable).fillMaxWidth(),
        )
        ExposedDropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            config.profiles.forEach { p ->
                DropdownMenuItem(
                    text = {
                        Column {
                            Text(p.name, style = MaterialTheme.typography.bodyLarge)
                            Text(p.summary(root), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    },
                    leadingIcon = {
                        if (p.id == config.activeProfile) Icon(Icons.Default.Check, contentDescription = "In use")
                        else Spacer(Modifier.size(24.dp))
                    },
                    onClick = {
                        expanded = false
                        if (p.id == config.activeProfile) return@DropdownMenuItem
                        val running = status.state == EngineState.RUNNING
                        val msg = HotspotController.selectProfile(p.id)
                            ?: if (running) "Switched to ${p.name} - the hotspot restarts with it" else "Switched to ${p.name}"
                        scope.launch { snackbar.showSnackbar(msg) }
                    },
                )
            }
        }
    }
}
