package com.oshri.multihotspot.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.HelpOutline
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuAnchorType
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.round

private val HELP_SIZE = 36.dp

/** A help icon inside a greyed-out part: what it says and where it is in [HelpSpots.box]. */
private class HelpSpot {
    var topic by mutableStateOf("")
    var text by mutableStateOf("")
    var at by mutableStateOf<Offset?>(null)
}

private class HelpSpots {
    val spots = mutableStateListOf<HelpSpot>()
    var box: LayoutCoordinates? = null
}

private val LocalHelpSpots = compositionLocalOf<HelpSpots?> { null }

/** A question mark that opens [text] (what [topic] is) in a dialog. It also works inside [WithHelpOnTop]. */
@Composable
fun HelpIcon(topic: String, text: String, modifier: Modifier = Modifier) {
    val spots = LocalHelpSpots.current
    if (spots == null) {
        HelpButton(topic, text, modifier)
        return
    }
    // Greyed out: only its place is kept here, WithHelpOnTop puts the working icon over it.
    val spot = remember { HelpSpot() }
    SideEffect { spot.topic = topic; spot.text = text }
    DisposableEffect(spots) {
        spots.spots += spot
        onDispose { spots.spots -= spot }
    }
    Spacer(
        modifier.size(HELP_SIZE).onGloballyPositioned { c ->
            val box = spots.box
            if (box != null && box.isAttached && c.isAttached) spot.at = box.localPositionOf(c, Offset.Zero)
        },
    )
}

/** [content] is greyed out and takes no taps: its help icons are drawn over it, so they can still be opened. */
@Composable
fun WithHelpOnTop(content: @Composable () -> Unit) {
    val spots = remember { HelpSpots() }
    Box(Modifier.onPlaced { spots.box = it }) {
        CompositionLocalProvider(LocalHelpSpots provides spots, content = content)
        spots.spots.forEach { s ->
            key(s) { s.at?.let { at -> HelpButton(s.topic, s.text, Modifier.offset { at.round() }) } }
        }
    }
}

@Composable
private fun HelpButton(topic: String, text: String, modifier: Modifier) {
    var open by remember { mutableStateOf(false) }
    Box(
        modifier.size(HELP_SIZE).clip(CircleShape).clickable(role = Role.Button) { open = true },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            Icons.AutoMirrored.Outlined.HelpOutline, contentDescription = "About: $topic",
            modifier = Modifier.size(20.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
    if (open) AlertDialog(
        onDismissRequest = { open = false },
        title = { Text(topic) },
        text = { Text(text, Modifier.verticalScroll(rememberScrollState())) },
        confirmButton = { TextButton(onClick = { open = false }) { Text("Close") } },
    )
}

/** A section's title, with a help icon when there is something to explain. */
@Composable
fun SectionLabel(text: String, help: String? = null) {
    Row(Modifier.padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(text, style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary, modifier = Modifier.weight(1f, fill = false))
        if (help != null) HelpIcon(text, help)
    }
}

/** A setting's name inside a section, with a help icon. */
@Composable
fun SettingLabel(text: String, help: String) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(text, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f, fill = false))
        HelpIcon(text, help)
    }
}

/** A line under a setting that says how things are now (not what the setting is: that is its help). */
@Composable
private fun Note(text: String) {
    Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
fun SwitchRow(title: String, help: String, checked: Boolean, note: String? = null, onChange: (Boolean) -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.weight(1f).padding(end = 12.dp)) {
            SettingLabel(title, help)
            if (note != null) Note(note)
        }
        Switch(checked = checked, onCheckedChange = onChange)
    }
}

/** One choice of several. */
@Composable
fun OptionRow(title: String, selected: Boolean, enabled: Boolean = true, note: String? = null, onSelect: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().selectable(selected = selected, enabled = enabled, role = Role.RadioButton, onClick = onSelect),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = selected, onClick = onSelect, enabled = enabled)
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            if (note != null) Note(note)
        }
    }
}

/** One of [choices] as a drop-down list. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun <T> ChoiceDropdown(label: String, choices: List<Pair<T, String>>, selected: T, onSelect: (T) -> Unit) {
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
