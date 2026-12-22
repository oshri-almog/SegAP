package com.oshri.multihotspot.mgmt

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.oshri.multihotspot.R
import com.oshri.multihotspot.ui.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/**
 * Keeps the management agent ([MgmtAgent]) running while the phone is enrolled and management is on, with a quiet
 * notification "Managed by <server>".
 *
 * Foreground service type "connectedDevice": the agent talks to external devices over USB and the network (the RC32
 * boards on the phone's USB port, and the management server); its prerequisite is met by CHANGE_WIFI_STATE, which
 * SegAP already holds, and it has no daily time limit (unlike "dataSync"). Plus "location" while the user shares the
 * phone's location and granted the permission: without it Android gives a service no location once the app is off
 * screen. Android 14 allows adding "location" only while the app is in the foreground; started at boot the service
 * runs without it until SegAP is next opened (or the permission is granted later in Android's settings): then
 * [MgmtAgent.startIfEnabled] updates it ([locationType] tells what it has).
 */
class MgmtService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var notifier: Job? = null
    private var foregroundFailed = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = true
        MgmtAgent.init(this)
        createChannel(this)
        if (!promote()) {
            foregroundFailed = true
            stopSelf()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (foregroundFailed) return START_NOT_STICKY
        val s = MgmtAgent.settings.value
        if (s == null || !s.enabled || s.removed) {
            stopSelf()
            return START_NOT_STICKY
        }
        // Every start: Android expects startForeground after startForegroundService; also picks up the location type.
        promote()
        MgmtAgent.start()
        if (notifier?.isActive != true) notifier = scope.launch {
            combine(MgmtAgent.state, MgmtAgent.settings) { st, se -> st to se }.collect { (st, se) ->
                if (se != null) getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, build(se, st))
            }
        }
        return START_STICKY
    }

    /** startForeground with the types that apply now (see the class comment); false if not even the base type works. */
    private fun promote(): Boolean {
        val base = ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
        val types = if (MgmtAgent.locationTypeWanted(this)) listOf(base or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION, base) else listOf(base)
        val s = MgmtAgent.settings.value
        val n = if (s != null) build(s, MgmtAgent.state.value) else buildText("Management server", "Starting...")
        for (t in types) {
            try {
                ServiceCompat.startForeground(this, NOTIFICATION_ID, n, t)
                locationType = (t and ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION) != 0
                return true
            } catch (e: Exception) {
                Log.w(TAG, "startForeground($t) refused: ${e.message}")
            }
        }
        return false
    }

    private fun build(s: MgmtSettings, st: MgmtAgent.State): Notification {
        val text = when (st.phase) {
            MgmtAgent.Phase.CONNECTED -> "Connected"
            MgmtAgent.Phase.CONNECTING -> st.message ?: "Connecting..."
            MgmtAgent.Phase.WAITING -> "Not connected: ${st.message ?: "no connection"}"
            MgmtAgent.Phase.REMOVED -> MgmtAgent.REMOVED_MESSAGE
            MgmtAgent.Phase.PAUSED, MgmtAgent.Phase.OFF -> "Off"
        }
        return buildText("Managed by ${s.displayName}", text)
    }

    private fun buildText(title: String, text: String): Notification =
        NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_hotspot)
            .setContentTitle(title)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(openIntent(this, 10))
            .build()

    override fun onDestroy() {
        running = false
        locationType = false
        MgmtAgent.stop()
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "SegAP-mgmt"
        const val CHANNEL_ID = "mgmt"
        const val NOTIFICATION_ID = 3
        private const val REMOVED_NOTIFICATION_ID = 4
        private const val ACTION_UPDATE = "com.oshri.multihotspot.MGMT_UPDATE"

        @Volatile
        var running = false
            private set

        /** The running service is a location foreground service too (it may use the location off screen). */
        @Volatile
        var locationType = false
            private set

        fun createChannel(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                nm.createNotificationChannel(NotificationChannel(CHANNEL_ID, "Management server", NotificationManager.IMPORTANCE_LOW))
            }
        }

        /**
         * Starts (or keeps) the service. Allowed from the app's screen and at boot; refused in the background
         * otherwise. @return false if Android refused.
         */
        fun start(context: Context): Boolean = try {
            ContextCompat.startForegroundService(context, Intent(context, MgmtService::class.java))
            true
        } catch (e: Exception) {
            Log.w(TAG, "can't start the management service now: ${e.message}")
            false
        }

        /** The location choice (or its permission) changed: the running service takes the foreground types that apply now. */
        fun update(context: Context) {
            try {
                ContextCompat.startForegroundService(context, Intent(context, MgmtService::class.java).setAction(ACTION_UPDATE))
            } catch (e: Exception) {
                Log.w(TAG, "can't update the management service now: ${e.message}")
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, MgmtService::class.java))
        }

        /** A one-off notification: the server removed this phone (the service stops, its notification goes). */
        fun notifyRemoved(context: Context, server: String) {
            val n = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_hotspot)
                .setContentTitle("Removed from $server")
                .setContentText(REMOVED_HINT)
                .setStyle(NotificationCompat.BigTextStyle().bigText(REMOVED_HINT))
                .setContentIntent(openIntent(context, 11))
                .setAutoCancel(true)
                .build()
            runCatching { context.getSystemService(NotificationManager::class.java).notify(REMOVED_NOTIFICATION_ID, n) }
        }

        private const val REMOVED_HINT =
            "${MgmtAgent.REMOVED_MESSAGE}. Enroll it again with a new code, or forget the server (Hotspot tab, Management server)."

        /** Opens SegAP on the Management screen. */
        private fun openIntent(context: Context, requestCode: Int): PendingIntent = PendingIntent.getActivity(
            context, requestCode,
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP).putExtra(MgmtAgent.EXTRA_OPEN, true),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }
}
