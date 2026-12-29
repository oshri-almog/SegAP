package com.oshri.multihotspot.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.view.View
import android.widget.RemoteViews
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.R
import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.startingText
import com.oshri.multihotspot.model.EngineStatus
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.netmap.LinkProber
import com.oshri.multihotspot.netmap.NetworkMap
import com.oshri.multihotspot.rc32.LinuxBoards
import com.oshri.multihotspot.rc32.Rc32Manager
import com.oshri.multihotspot.service.HotspotService
import com.oshri.multihotspot.ui.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Home-screen widget: hotspot on/off with a button, Wi-Fi name and channel, and every device SegAP knows of, as a
 * tree under the phone (the network map's, [widgetRows]): each hotspot network with its devices, each RC32 with the
 * HaLowRouter units behind it and theirs. The list scrolls ([WidgetListService]). It is redrawn whenever the app
 * learns something new (see [observe]): every few seconds while the hotspot runs (the foreground service polls), and
 * on demand (refresh button, the system's periodic update).
 */
class HotspotWidget : AppWidgetProvider() {

    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) = refreshAsync(context)

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == ACTION_REFRESH) refreshAsync(context)
    }

    /**
     * Draws what's known now, then asks the engine and draws again (within the receiver's time limit). The RC32s get
     * a short turn too: one of them is asked for its devices (at most 3 s; the rest show what was known).
     */
    private fun refreshAsync(context: Context) {
        val pending = goAsync()
        HotspotController.init(context)
        render(context, force = true)
        CoroutineScope(Dispatchers.Main).launch {
            try {
                withTimeoutOrNull(6_000) { HotspotController.refresh() }
                withTimeoutOrNull(3_000) { Rc32Manager.refreshForWidget() }
                render(context, force = true)
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        const val ACTION_REFRESH = "com.oshri.multihotspot.WIDGET_REFRESH"

        /** What the widgets' header shows now; it isn't redrawn while it stays the same. */
        @Volatile private var lastShown: String? = null

        /** The rows the list shows now ([WidgetListService] reads them), and when they were sent (elapsed ms). */
        @Volatile private var shownRows: List<WidgetRow>? = null
        @Volatile private var rowsAt = 0L

        /** Redraws the widgets whenever what they show may have changed. */
        fun observe(context: Context, scope: CoroutineScope) {
            val app = context.applicationContext
            scope.launch {
                // More than five flows: the list form of combine.
                combine(
                    listOf(
                        HotspotController.config, HotspotController.status, HotspotController.busy,
                        HotspotController.error, HotspotController.backend, HotspotController.capabilities,
                        HotspotController.usb, Rc32Manager.states, LinuxBoards.states, LinkProber.results,
                    ),
                ) { }.collect { render(app) }
            }
        }

        // The list's source and its updates: their replacement (RemoteCollectionItems) needs Android 12, and these
        // work from Android 11 on.
        @Suppress("DEPRECATION")
        fun render(context: Context, force: Boolean = false) {
            val manager = AppWidgetManager.getInstance(context)
            val ids = manager.getAppWidgetIds(ComponentName(context, HotspotWidget::class.java))
            if (ids.isEmpty()) return
            val c = HotspotController.config.value
            val s = HotspotController.status.value
            val busy = HotspotController.busy.value
            val error = HotspotController.error.value
            val backend = HotspotController.backend.value
            val running = s.state == EngineState.RUNNING

            val title = when {
                busy != null -> busy
                running -> "Hotspot on"
                s.state == EngineState.STARTING -> startingText(s.reason)
                s.state == EngineState.FAILED -> "Hotspot stopped (error)"
                s.state == EngineState.UNKNOWN && s.reason.isNotBlank() -> "Hotspot state unknown"
                else -> "Hotspot off"
            }
            val profile = c.profiles.firstOrNull { it.id == c.activeProfile }?.name
            val info = buildList {
                add(c.ssid)
                if (running) add(shortRadio(c, s, backend))
                if (running) add(if (s.upstream.isBlank()) "no internet source" else "via ${HotspotController.upstreamName(s.upstream)}")
            }.joinToString(" · ")
            // Every device, as on the network map: the hotspot's, and the HaLow side of the RC32s whether the hotspot
            // runs or not (the RC32s work without it).
            val rows = currentRows(context)
            val empty = widgetEmptyText(s.state, busy != null, s.reason.isNotBlank())
            val message = error?.lineSequence()?.filter { it.isNotBlank() }?.take(2)?.joinToString(" ")
            val key = listOf(title, info, message, running, profile, empty).toString()
            val now = SystemClock.elapsedRealtime()
            val headerDue = force || key != lastShown
            val listDue = force || listRedrawDue(rows, shownRows, now - rowsAt)
            if (!headerDue && !listDue) return
            // The list reads them when told to (below), or when the launcher binds it anew.
            if (listDue) {
                shownRows = rows
                rowsAt = now
            }
            if (headerDue) {
                lastShown = key
                manager.updateAppWidget(ids, header(context, title, info, profile, running, busy, message, empty))
            }
            if (listDue) manager.notifyAppWidgetViewDataChanged(ids, R.id.widget_list)
        }

        /** The rows of the list: as last drawn, or now when this process hasn't drawn yet. */
        internal fun listRows(context: Context): List<WidgetRow> = shownRows ?: currentRows(context)

        /** The network map now, as the widget's rows (see NetworkMapScreen: the map is built from the same state). */
        private fun currentRows(context: Context): List<WidgetRow> {
            val s = HotspotController.status.value
            val running = s.state == EngineState.RUNNING
            val map = NetworkMap.build(
                config = HotspotController.config.value, clients = s.clients, hotspotRunning = running,
                gatewaysKnown = HotspotController.capabilities.value.firewall, usb = HotspotController.usb.value,
                rc32 = Rc32Manager.states.value, upstream = s.upstream.takeIf { it.isNotBlank() }?.let { HotspotController.upstreamName(it) },
                phoneName = Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() } ?: Build.MODEL,
                probes = LinkProber.results.value, linux = LinuxBoards.ofLinks(HotspotController.config.value),
            )
            return widgetRows(map, running)
        }

        /** Everything but the list's rows: header, buttons, the list's source and its text when empty. */
        @Suppress("DEPRECATION") // setRemoteAdapter(Intent): see render.
        private fun header(
            context: Context, title: String, info: String, profile: String?, running: Boolean, busy: String?, message: String?, empty: String,
        ): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_hotspot)
            views.setTextViewText(R.id.widget_title, title)
            views.setTextViewText(R.id.widget_info, info)
            views.setTextViewText(R.id.widget_profile, "${profile ?: "Profile"}  ▾")
            views.setInt(R.id.widget_icon, "setImageAlpha", if (running) 255 else 120)
            views.setTextViewText(R.id.widget_toggle, if (busy != null) "…" else if (running) "Turn off" else "Turn on")
            views.setInt(R.id.widget_toggle, "setBackgroundResource",
                if (running) R.drawable.widget_button_off else R.drawable.widget_button_on)
            views.setViewVisibility(R.id.widget_message, if (message != null) View.VISIBLE else View.GONE)
            views.setTextViewText(R.id.widget_message, message ?: "")

            // The device tree: a list the launcher fills from WidgetListService, one adapter for every widget.
            views.setRemoteAdapter(R.id.widget_list, Intent(context, WidgetListService::class.java))
            views.setEmptyView(R.id.widget_list, R.id.widget_empty)
            views.setTextViewText(R.id.widget_empty, empty)
            // A row opens the app. Mutable, as a list's template must be (each row fills it in); explicit, so safe.
            views.setPendingIntentTemplate(R.id.widget_list, PendingIntent.getActivity(
                context, 2, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            ))

            views.setOnClickPendingIntent(R.id.widget_root, PendingIntent.getActivity(
                context, 0, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            ))
            views.setOnClickPendingIntent(R.id.widget_profile, PendingIntent.getActivity(
                context, 1, Intent(context, ProfilePickerActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            ))
            views.setOnClickPendingIntent(R.id.widget_refresh, PendingIntent.getBroadcast(
                context, 0, Intent(context, HotspotWidget::class.java).setAction(ACTION_REFRESH),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            ))
            // Through the foreground service: Android lets a widget tap start one, and starting or stopping can
            // take longer than a broadcast receiver may run.
            views.setOnClickPendingIntent(R.id.widget_toggle, PendingIntent.getForegroundService(
                context, 0, Intent(context, HotspotService::class.java).setAction(HotspotService.ACTION_TOGGLE),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            ))
            return views
        }

        /** Band and channel in few words (the widget is narrow): the actual frequency for the phone's own hotspot. */
        private fun shortRadio(c: HotspotConfig, s: EngineStatus, backend: BackendKind?): String {
            val f = s.frequencyMhz
            return when {
                backend == BackendKind.SHIZUKU && f > 0 ->
                    if (f < 3000) "ch ${(f - 2407) / 5} · 2.4 GHz" else "ch ${(f - 5000) / 5} · 5 GHz"
                backend == BackendKind.SHIZUKU && c.band5 -> if (c.channel5 == 0) "5 GHz" else "ch ${c.channel5} · 5 GHz"
                s.state == EngineState.RUNNING && f in 2412..2472 -> "ch ${(f - 2407) / 5} · 2.4 GHz"
                else -> if (c.channel == 0) "2.4 GHz" else "ch ${c.channel} · 2.4 GHz"
            }
        }
    }
}
