package com.oshri.multihotspot.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.WifiTethering
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.unit.dp
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.HotspotProfile
import kotlinx.coroutines.launch

/** Name dialog request: a new profile, or renaming [profile]. */
private data class NameEdit(val profile: HotspotProfile?)

/**
 * Hotspot tab, top: the saved hotspot profiles (Wi-Fi name, channel, radio settings, engine). Tapping one only
 * chooses which profile is edited below ([editing]); the profile in use is chosen in the Status tab or the widget.
 * [dirty]: the tab has unsaved edits (switching would lose them). [onEdit]: edit that profile.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ProfileSection(config: HotspotConfig, editing: String, dirty: Boolean, busy: Boolean, onEdit: (HotspotProfile) -> Unit) {
    val snackbar = LocalSnackbar.current
    val scope = rememberCoroutineScope()
    var menu by remember { mutableStateOf(false) }
    var nameEdit by remember { mutableStateOf<NameEdit?>(null) }
    var deleting by remember { mutableStateOf<HotspotProfile?>(null) }
    fun say(msg: String) { scope.launch { snackbar.showSnackbar(msg) } }
    val edited = config.profiles.firstOrNull { it.id == editing }
    val inUse = config.profiles.firstOrNull { it.id == config.activeProfile }

    Column {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f)) {
                SectionLabel(
                    "Edit profile",
                    "Tap a profile to edit it. A profile holds the hotspot settings below: Wi-Fi name, channel, max devices, radio " +
                        "settings and engine. The networks and their passwords are shared by all profiles.\n\n" +
                        "In use (the one the hotspot runs, with the hotspot icon): \"${inUse?.name ?: ""}\", chosen in the Status tab or the " +
                        "widget. Its saved settings take effect when you tap Apply changes, or at the next start. Saving another " +
                        "profile changes nothing until you choose it.",
                )
            }
            Box {
                IconButton(onClick = { menu = true }) { Icon(Icons.Default.MoreVert, contentDescription = "Profile actions") }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    if (edited != null) DropdownMenuItem(
                        text = { Text("New profile from \"${edited.name}\"") },
                        leadingIcon = { Icon(Icons.Default.Add, null) },
                        onClick = { menu = false; if (dirty) say("Save or discard your changes first") else nameEdit = NameEdit(null) },
                    )
                    if (edited != null) DropdownMenuItem(
                        text = { Text("Rename \"${edited.name}\"") },
                        leadingIcon = { Icon(Icons.Default.Edit, null) },
                        onClick = { menu = false; nameEdit = NameEdit(edited) },
                    )
                    if (edited != null && edited.id != config.activeProfile) DropdownMenuItem(
                        text = { Text("Delete \"${edited.name}\"") },
                        leadingIcon = { Icon(Icons.Default.Delete, null) },
                        onClick = { menu = false; deleting = edited },
                    )
                }
            }
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            config.profiles.forEach { p ->
                FilterChip(
                    selected = p.id == editing,
                    enabled = !busy,
                    onClick = {
                        when {
                            p.id == editing -> Unit
                            dirty -> say("Save or discard your changes first")
                            else -> onEdit(p)
                        }
                    },
                    label = { Text(p.name) },
                    leadingIcon = if (p.id == config.activeProfile) {
                        { Icon(Icons.Default.WifiTethering, contentDescription = "In use", Modifier.size(FilterChipDefaults.IconSize)) }
                    } else null,
                )
            }
        }
    }

    nameEdit?.let { edit ->
        var name by remember(edit) { mutableStateOf(edit.profile?.name ?: "Profile ${config.profiles.size + 1}") }
        var error by remember(edit) { mutableStateOf<String?>(null) }
        AlertDialog(
            onDismissRequest = { nameEdit = null },
            title = { Text(if (edit.profile == null) "New profile" else "Rename profile") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (edit.profile == null) Text(
                        "Starts as a copy of the saved settings of \"${edited?.name ?: ""}\" and opens here for editing. " +
                            "It isn't put in use: choose that in the Status tab or the widget.",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    OutlinedTextField(
                        value = name, onValueChange = { name = it; error = null }, label = { Text("Name") }, singleLine = true,
                        isError = error != null, supportingText = { error?.let { Text(it) } }, modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    if (edit.profile == null) {
                        val r = HotspotController.addProfile(name, edited ?: return@TextButton)
                        error = r.exceptionOrNull()?.message
                        r.getOrNull()?.let { id -> HotspotController.config.value.profiles.firstOrNull { it.id == id }?.let(onEdit) }
                    } else error = HotspotController.renameProfile(edit.profile.id, name)
                    if (error == null) nameEdit = null
                }) { Text(if (edit.profile == null) "Create" else "Rename") }
            },
            dismissButton = { TextButton(onClick = { nameEdit = null }) { Text("Cancel") } },
        )
    }

    deleting?.let { p ->
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text("Delete \"${p.name}\"?") },
            text = { Text("Its settings (Wi-Fi name \"${p.ssid}\", channel, radio) are removed. The networks aren't affected.") },
            confirmButton = {
                TextButton(onClick = {
                    HotspotController.deleteProfile(p.id)?.let { say(it) }
                    deleting = null
                }) { Text("Delete") }
            },
            dismissButton = { TextButton(onClick = { deleting = null }) { Text("Cancel") } },
        )
    }
}
