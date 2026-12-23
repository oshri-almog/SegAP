package com.oshri.multihotspot.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.mgmt.MgmtAgent
import com.oshri.multihotspot.rc32.Rc32Prepare
import kotlinx.coroutines.launch

/**
 * "Prepare for management" for the RC32 with [serial] on the phone's USB (with a link or not, USB networking on or
 * off: only its console is used): automatic updates on, a new admin password (kept as its saved login) and a new
 * rescue Wi-Fi password, shown here once. Pairing with the management server is the server's (usb.pair).
 */
@Composable
fun PrepareRc32Dialog(serial: String, name: String, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    val enrolled = MgmtAgent.settings.value != null
    var running by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf<Rc32Prepare.Outcome?>(null) }
    var error by remember { mutableStateOf<String?>(null) }

    val done = result
    AlertDialog(
        onDismissRequest = { if (!running) onDismiss() },
        title = { Text(if (done != null) "$name prepared" else "Prepare $name for management?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                when {
                    done != null -> SelectionContainer {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            prepareResultLines(done, enrolled).forEach { Text(it, style = MaterialTheme.typography.bodyMedium) }
                        }
                    }
                    running -> {
                        Text("Talking to the RC32 over USB...", style = MaterialTheme.typography.bodyMedium)
                        LinearProgressIndicator(Modifier.fillMaxWidth())
                    }
                    else -> Text(prepareIntro(enrolled), style = MaterialTheme.typography.bodyMedium)
                }
                error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            if (done != null) TextButton(onClick = onDismiss) { Text("Done") }
            else TextButton(enabled = !running, onClick = {
                running = true
                error = null
                scope.launch {
                    HotspotController.prepareRc32(serial, Rc32Prepare.Plan()).fold(
                        onSuccess = {
                            result = it
                            MgmtAgent.reportPrepared(it)
                        },
                        onFailure = { error = it.message ?: "Something went wrong talking to the RC32" },
                    )
                    // Shown here: the board's card needn't repeat it.
                    HotspotController.config.value.usbLinks.firstOrNull { it.serial == serial }?.id?.let { HotspotController.clearUsbError(it) }
                    HotspotController.clearUsbError(serial)
                    running = false
                }
            }) { Text(if (error != null) "Try again" else "Prepare") }
        },
        dismissButton = { if (done == null) TextButton(enabled = !running, onClick = onDismiss) { Text("Cancel") } },
    )
}
