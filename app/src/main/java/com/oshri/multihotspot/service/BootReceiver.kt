package com.oshri.multihotspot.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.mgmt.MgmtAgent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * After the phone starts (or SegAP is updated): brings the USB links up, so RC32s plugged into the phone get their
 * addresses, routes and firewall without SegAP being opened first. A device that lost power while the hotspot had its
 * only Wi-Fi interface gets its Wi-Fi back. Other phones without links run nothing here (no su).
 * The hotspot itself is never started at boot. An enrolled phone also reconnects to its management server.
 */
class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        val pending = goAsync()
        HotspotController.init(context)
        // An enrolled phone reconnects to its management server (a foreground service may start from these broadcasts).
        MgmtAgent.startIfEnabled(context)
        CoroutineScope(Dispatchers.Main).launch {
            try {
                // Within the time a background broadcast may take: root check (up to 15 s) + the USB part's start (20 s).
                withTimeoutOrNull(50_000) { HotspotController.onBoot() }
            } finally {
                pending.finish()
            }
        }
    }
}
