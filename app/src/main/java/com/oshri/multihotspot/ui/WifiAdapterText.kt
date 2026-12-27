package com.oshri.multihotspot.ui

import com.oshri.multihotspot.engine.DriverlessAdapter
import com.oshri.multihotspot.engine.LoadableAdapter
import com.oshri.multihotspot.engine.WifiIface
import com.oshri.multihotspot.engine.WifiIfaces
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.EngineStatus
import com.oshri.multihotspot.model.RadioIface

/*
 * What the Hotspot tab offers and says about the Wi-Fi adapters, as plain functions (no Compose), so it can be tested
 * on the JVM.
 */

/** One choice of "Wi-Fi adapter for the hotspot"; [value]: as the profile saves it ([RadioIface]). */
data class AdapterChoice(val value: String, val title: String, val note: String? = null, val enabled: Boolean = true)

const val ONE_WIFI_NOTE = "This device's Wi-Fi can't be a hotspot and a Wi-Fi connection at once: its Wi-Fi turns off while the " +
    "hotspot runs, and devices get internet from mobile data."

/**
 * The adapters to choose from. [found]: what the engine sees (null = not known). [inUse]: the values the profile holds
 * now (saved, and as edited): these are always offered, also when their adapter isn't plugged in.
 */
fun adapterChoices(found: WifiIfaces?, inUse: Collection<String>): List<AdapterChoice> = buildList {
    add(AdapterChoice(RadioIface.BUILT_IN, "Built-in Wi-Fi", when (found?.alongside) {
        true -> "Works alongside the phone's own Wi-Fi connection."
        false -> ONE_WIFI_NOTE
        null -> null
    }))
    val usb = found?.usb.orEmpty()
    // One is plugged in, but which it is can't be told without a driver.
    val driverless = found?.driverless.orEmpty().isNotEmpty()
    val loadable = found?.loadable.orEmpty()
    usb.filter { it.mac != null }.distinctBy { it.mac }.forEach { w ->
        val details = listOfNotNull(w.mac, w.driver.takeIf { w.product != null }, w.name).joinToString(" · ")
        add(AdapterChoice(RadioIface.usb(w.mac!!), adapterName(w), when (w.canHost) {
            false -> "Can't run a hotspot with this device's driver for it.\n$details"
            else -> details
        }, enabled = w.canHost != false))
    }
    inUse.distinct().forEach { v ->
        val mac = RadioIface.usbMac(v) ?: return@forEach
        if (none { it.value == v }) add(AdapterChoice(v, "USB Wi-Fi adapter", when {
            found == null -> mac
            loadable.isNotEmpty() -> "$mac · looked for when the hotspot starts"
            driverless -> "$mac · not found"
            else -> "$mac · not connected"
        }))
    }
    add(AdapterChoice(RadioIface.ANY_USB, "Any USB Wi-Fi adapter", when {
        found == null -> null
        usb.any { it.canHost != false } -> "Uses whichever one is plugged in."
        loadable.size == 1 -> "${adapterName(loadable[0])}: SegAP loads its driver when the hotspot starts."
        loadable.isNotEmpty() -> "Uses one of those plugged in: SegAP loads its driver when the hotspot starts."
        usb.isEmpty() -> if (driverless) "The one plugged in has no driver on this device." else "Not connected."
        else -> "The one plugged in can't run a hotspot."
    }))
    // Only where it is another interface than the built-in choice.
    if (found?.builtIn == RadioIface.BUILT_IN || RadioIface.PHONE_WIFI in inUse) {
        add(AdapterChoice(RadioIface.PHONE_WIFI, "wlan0 (not recommended)", "The phone's own Wi-Fi interface: its Wi-Fi is off meanwhile."))
    }
}

fun adapterName(w: WifiIface): String = w.product ?: w.driver ?: "USB Wi-Fi adapter"

fun adapterName(a: LoadableAdapter): String = a.product ?: a.chip

/**
 * Why an adapter that is plugged in isn't among the choices. [release]: this device's kernel, which a driver has to be
 * made for; null if not known. [error]: why SegAP's own drivers couldn't be installed ([WifiIfaces.driversError]).
 */
fun driverlessText(a: DriverlessAdapter, release: String?, error: String? = null): String =
    "${a.product?.let { "$it (${a.usbId})" } ?: "The adapter ${a.usbId}"} is plugged in, but this device has no driver for it, " +
        (if (error != null) "and SegAP couldn't install its own drivers: $error. "
        else "and SegAP has none for this device's system${release?.let { " ($it)" }.orEmpty()}. ") + "The hotspot can't use it."

/** About an adapter whose driver SegAP brings, on a profile that uses [iface]. */
fun loadableText(a: LoadableAdapter, iface: String): String =
    "${a.product?.let { "$it (${a.chip}, ${a.usbId})" } ?: "The adapter ${a.usbId} (${a.chip})"} is plugged in. This device has no " +
        "driver for it, but SegAP has one: it loads it when the hotspot starts on the adapter, and removes it when the hotspot stops." +
        if (RadioIface.isUsb(iface)) "" else " To use it, choose \"Any USB Wi-Fi adapter\"."

/** Said when no USB Wi-Fi adapter is plugged in at all; null when one is, or when that isn't known. */
fun plugInText(found: WifiIfaces?): String? =
    if (found == null || found.usb.isNotEmpty() || found.driverless.isNotEmpty() || found.loadable.isNotEmpty()) null
    else "No USB Wi-Fi adapter is plugged in. To use one, plug it into the USB port (on a phone, with a USB OTG adapter)."

/**
 * The hotspot turns the phone's Wi-Fi off on adapter [iface], whatever the profile's setting for it says: wlan0, and
 * the built-in Wi-Fi where that can't be a hotspot and a connection at once.
 */
fun wifiHasToBeOff(iface: String, found: WifiIfaces?): Boolean =
    iface == RadioIface.PHONE_WIFI || (iface == RadioIface.BUILT_IN && found?.alongside == false)

/** The explanation of "Transmit power" for a hotspot on adapter [iface]: a USB adapter is a radio of its own. */
fun txPowerHelp(iface: String): String =
    "Lower power: shorter range (devices further away drop off), less interference with neighbours, a little less battery. " +
        (if (RadioIface.isUsb(iface)) "It is a limit for the USB adapter only, " else
            "It is a limit for the whole Wi-Fi radio - the phone's own Wi-Fi connection too - ") +
        "while the hotspot runs, and never goes above the legal maximum."

/** The Status tab's line for a hotspot on a USB adapter: "USB Wi-Fi adapter: RTL8812AU (wlan1)"; null on the built-in. */
fun adapterLine(status: EngineStatus, found: WifiIfaces?): String? {
    if (status.state != EngineState.RUNNING || !status.onUsbRadio) return null
    val name = found?.usb?.firstOrNull { it.name == status.iface }?.let { it.product ?: it.driver }
    return listOfNotNull("USB Wi-Fi adapter" + if (name != null) ":" else "", name, status.iface.takeIf { it.isNotBlank() }?.let { "($it)" })
        .joinToString(" ")
}
