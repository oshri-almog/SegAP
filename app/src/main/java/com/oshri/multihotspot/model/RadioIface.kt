package com.oshri.multihotspot.model

/**
 * The Wi-Fi adapter the hotspot runs on ([HotspotConfig.iface]), as config.json, the profiles and the engine write it:
 *
 *     swlan0      the built-in Wi-Fi (the default; the engine uses swlan0 if there is one, else wlan0 with Wi-Fi off)
 *     wlan0       the built-in Wi-Fi's own interface, explicitly (Wi-Fi has to be off)
 *     usb         any USB Wi-Fi adapter that is plugged in
 *     usb:<mac>   the USB Wi-Fi adapter with that permanent address (lower case, colons)
 *
 * On a USB adapter the phone's own Wi-Fi may stay on: it is then the hotspot's internet source.
 */
object RadioIface {
    const val BUILT_IN = "swlan0"
    const val PHONE_WIFI = "wlan0"
    const val ANY_USB = "usb"
    private val USB_MAC = Regex("^usb:(([0-9a-f]{2}:){5}[0-9a-f]{2})$")

    fun isBuiltIn(iface: String): Boolean = iface == BUILT_IN || iface == PHONE_WIFI

    fun isUsb(iface: String): Boolean = iface == ANY_USB || usbMac(iface) != null

    /** The adapter a "usb:<mac>" value names; null for any other value. */
    fun usbMac(iface: String): String? = USB_MAC.matchEntire(iface)?.groupValues?.get(1)

    /** The value for the USB adapter with [mac] (as [Mac.normalize] writes it). */
    fun usb(mac: String): String = "$ANY_USB:$mac"

    fun valid(iface: String): Boolean = isBuiltIn(iface) || isUsb(iface)
}

/**
 * The running hotspot of [config] has taken the device's only built-in Wi-Fi interface (no swlan0: a car's head unit), so
 * the engine turned Wi-Fi off for it.
 */
fun EngineStatus.tookOnlyWifi(config: HotspotConfig?): Boolean =
    state == EngineState.RUNNING && radio == "builtin" && iface == RadioIface.PHONE_WIFI && config?.iface == RadioIface.BUILT_IN

/**
 * The profile on adapter [value]. wlan0 needs the phone's Wi-Fi off; coming back from it, the phone may keep its
 * Wi-Fi again.
 */
fun HotspotProfile.withIface(value: String): HotspotProfile = copy(
    iface = value,
    wifiMode = when {
        value == RadioIface.PHONE_WIFI -> WifiMode.OFF
        iface == RadioIface.PHONE_WIFI -> WifiMode.KEEP
        else -> wifiMode
    },
)
