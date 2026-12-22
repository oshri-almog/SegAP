package com.oshri.multihotspot.mgmt

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.BatteryManager
import android.os.Looper
import androidx.core.content.ContextCompat

/** The phone's battery, from the system's sticky battery broadcast (no receiver is registered). */
internal fun readBattery(context: Context): Telemetry.Battery? {
    val i = runCatching { context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) }.getOrNull() ?: return null
    val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
    val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
    val status = i.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
    val plugged = i.getIntExtra(BatteryManager.EXTRA_PLUGGED, -1)
    val temp = i.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE)
    return Telemetry.Battery(
        pct = if (level >= 0 && scale > 0) level * 100 / scale else null,
        charging = when (status) {
            BatteryManager.BATTERY_STATUS_CHARGING, BatteryManager.BATTERY_STATUS_FULL -> true
            BatteryManager.BATTERY_STATUS_DISCHARGING, BatteryManager.BATTERY_STATUS_NOT_CHARGING -> false
            else -> if (plugged >= 0) plugged != 0 else null
        },
        // Tenths of a degree Celsius.
        tempC = if (temp != Int.MIN_VALUE) temp / 10.0 else null,
    )
}

/**
 * The phone's position for the telemetry, from Android's own GPS and network providers (no Google Play services).
 * Listens only while [update] says so: the user shares the location, the server asks for it, and the permission is
 * granted. Readings keep coming with the screen off because the management service is then a "location" foreground
 * service (see MgmtService).
 */
internal class LocationTracker(private val context: Context) {
    private val lm: LocationManager? = context.getSystemService(LocationManager::class.java)
    @Volatile private var best: Location? = null
    private var listeningEvery = 0L
    private val lock = Any()

    private val listener = object : LocationListener {
        override fun onLocationChanged(location: Location) = consider(location)
        override fun onProviderEnabled(provider: String) {}
        override fun onProviderDisabled(provider: String) {}
    }

    /** Starts or stops listening; [everyMs]: how often a fix is useful (the telemetry interval). */
    @SuppressLint("MissingPermission")
    fun update(want: Boolean, everyMs: Long) {
        val m = lm ?: return
        synchronized(lock) {
            val fine = granted(context, Manifest.permission.ACCESS_FINE_LOCATION)
            val coarse = granted(context, Manifest.permission.ACCESS_COARSE_LOCATION)
            val every = everyMs.coerceAtLeast(MIN_EVERY_MS)
            if (!want || !(fine || coarse)) {
                if (listeningEvery != 0L) runCatching { m.removeUpdates(listener) }
                listeningEvery = 0L
                if (!want) best = null
                return
            }
            if (listeningEvery == every) return
            runCatching { m.removeUpdates(listener) }
            val providers = buildList {
                if (fine) add(LocationManager.GPS_PROVIDER)
                add(LocationManager.NETWORK_PROVIDER)
            }.filter { p -> runCatching { m.allProviders.contains(p) }.getOrDefault(false) }
            providers.forEach { p ->
                runCatching { m.getLastKnownLocation(p) }.getOrNull()?.let { consider(it) }
                runCatching { m.requestLocationUpdates(p, every, 0f, listener, Looper.getMainLooper()) }
            }
            listeningEvery = every
        }
    }

    /** The best recent fix (at most [maxAgeMs] old), or null. */
    fun current(now: Long = System.currentTimeMillis(), maxAgeMs: Long = MAX_AGE_MS): Telemetry.Location? {
        val l = best ?: return null
        if (now - l.time > maxAgeMs) return null
        return Telemetry.Location(
            lat = l.latitude, lon = l.longitude,
            accM = if (l.hasAccuracy()) l.accuracy.toDouble() else null,
            altM = if (l.hasAltitude()) l.altitude else null,
            time = l.time,
        )
    }

    private fun consider(l: Location) {
        val cur = best
        if (isBetterFix(l.time, if (l.hasAccuracy()) l.accuracy else null, cur?.time, cur?.takeIf { it.hasAccuracy() }?.accuracy)) best = l
    }

    companion object {
        private const val MIN_EVERY_MS = 5_000L
        /** Older positions are left out: a stale one would put the signal readings in the wrong place. */
        const val MAX_AGE_MS = 15 * 60_000L

        fun hasPermission(context: Context): Boolean =
            granted(context, Manifest.permission.ACCESS_FINE_LOCATION) || granted(context, Manifest.permission.ACCESS_COARSE_LOCATION)

        private fun granted(context: Context, p: String) =
            ContextCompat.checkSelfPermission(context, p) == PackageManager.PERMISSION_GRANTED

        /**
         * Whether a fix at [time] with [acc] (m, null = unknown) replaces the current one: much newer always; else
         * the more accurate, or the newer when it isn't much less accurate.
         */
        fun isBetterFix(time: Long, acc: Float?, curTime: Long?, curAcc: Float?): Boolean {
            if (curTime == null) return true
            val dt = time - curTime
            if (dt > 60_000) return true
            if (dt < -60_000) return false
            if (acc == null) return curAcc == null && dt > 0
            if (curAcc == null) return true
            val dAcc = acc - curAcc
            return dAcc < 0 || (dt > 0 && dAcc <= 50f)
        }
    }
}
