package com.oshri.multihotspot.ui

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbManager
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.oshri.multihotspot.HotspotController
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.collectLatest

/**
 * Hotspot tab: which Wi-Fi adapter the edited profile's hotspot runs on ([iface]; [saved]: before the edits). [look]:
 * the adapters of this device. [active]: the profile's engine can use them and root is there, so they are looked for.
 */
@Composable
fun WifiAdapterSection(
    iface: String, saved: String, look: HotspotController.WifiLook, active: Boolean, hotspotRunning: Boolean, onSelect: (String) -> Unit,
) {
    if (active) LookForAdapters(hotspotRunning)
    val found = look.found
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        SectionLabel(
            "Wi-Fi adapter for the hotspot",
            "Built-in Wi-Fi: the Wi-Fi of this device itself.\n\n" +
                "A USB Wi-Fi adapter: the hotspot runs on the adapter, and the phone's own Wi-Fi can stay connected and give it " +
                "internet. The device needs a driver for the adapter. SegAP has its own for some adapters and devices, and loads it " +
                "while the hotspot runs.\n\n" +
                "Any USB Wi-Fi adapter: whichever one is plugged in when the hotspot starts.\n\n" +
                "wlan0, where it is offered: the phone's own Wi-Fi interface, so the phone's Wi-Fi is off meanwhile. When the " +
                "hotspot stops, SegAP switches the interface back to normal Wi-Fi.",
        )
        adapterChoices(found, listOf(iface, saved)).forEach { c ->
            OptionRow(c.title, selected = c.value == iface, enabled = c.enabled, note = c.note) { onSelect(c.value) }
        }
        found?.loadable?.forEach { MessageCard("SegAP has a driver for this adapter", loadableText(it, iface), error = false) }
        found?.driverless?.forEach { MessageCard("No driver for this adapter", driverlessText(it, System.getProperty("os.version"), found.driversError), error = true) }
        val text = if (look.failed) "Couldn't read this device's Wi-Fi adapters." else plugInText(found)
        if (text != null) Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (active) OutlinedButton(onClick = { HotspotController.lookForWifiAdapters() }, enabled = !look.looking) {
            Text(if (look.looking) "Looking..." else "Look again")
        }
    }
}

/** Looks for the adapters when the screen opens, when the hotspot starts or stops, and when a USB device comes or goes. */
@Composable
private fun LookForAdapters(hotspotRunning: Boolean) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    LaunchedEffect(lifecycleOwner, hotspotRunning) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            usbChanges(context).collectLatest { plugged ->
                HotspotController.lookForWifiAdapters()
                // A new adapter's interface comes a moment after the device itself (its driver starts, loads firmware).
                if (plugged) for (ms in listOf(1_500L, 3_500L)) {
                    delay(ms)
                    HotspotController.lookForWifiAdapters()
                }
            }
        }
    }
}

/** false at once, then true for every USB device plugged in or out while collected. */
private fun usbChanges(context: Context): Flow<Boolean> = callbackFlow {
    val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) { trySend(true) }
    }
    val filter = IntentFilter(UsbManager.ACTION_USB_DEVICE_ATTACHED).apply { addAction(UsbManager.ACTION_USB_DEVICE_DETACHED) }
    ContextCompat.registerReceiver(context, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    trySend(false)
    awaitClose { context.unregisterReceiver(receiver) }
}
