package com.oshri.multihotspot.engine

import com.oshri.multihotspot.model.Mac

/** One Wi-Fi interface the hotspot could run on. */
data class WifiIface(
    val name: String,
    /** A plugged-in USB adapter; otherwise the built-in Wi-Fi. */
    val usb: Boolean,
    /** The adapter's permanent address, lower case; null if not known. */
    val mac: String?,
    /** It can run an access point; null = the engine can't tell. */
    val canHost: Boolean?,
    val driver: String?,
    /** USB ids, "0bda:8812". */
    val usbId: String?,
    val product: String?,
)

/** A plugged-in USB Wi-Fi adapter that has no driver until the hotspot starts: SegAP loads its own then ([UsbDrivers]). */
data class LoadableAdapter(val usbId: String, val module: String, val chip: String, val product: String?)

/** A USB Wi-Fi adapter that is plugged in, but that neither this device nor SegAP has a driver for. */
data class DriverlessAdapter(val usbId: String, val product: String?)

/** This device's Wi-Fi adapters, from "mh_engine.sh wifi-ifaces". */
data class WifiIfaces(
    /** The interface "built-in Wi-Fi" means here ("swlan0", or "wlan0" on devices with one interface). */
    val builtIn: String? = null,
    /** The built-in one works alongside the phone's own Wi-Fi; false = that is turned off meanwhile; null = not known. */
    val alongside: Boolean? = null,
    val ifaces: List<WifiIface> = emptyList(),
    val driverless: List<DriverlessAdapter> = emptyList(),
    val loadable: List<LoadableAdapter> = emptyList(),
    /** Why SegAP's own drivers couldn't be installed ([UsbDrivers.problem]): one of [driverless] may have one after all. */
    val driversError: String? = null,
) {
    val usb: List<WifiIface> get() = ifaces.filter { it.usb }

    companion object {
        /**
         * Reads the command's lines, "-" = not known; others are skipped:
         *
         *     BUILTIN <iface> <0|1>
         *     WIFIIF <iface> <builtin|usb> <mac|-> <ap 1|0|-> <driver|-> <vid:pid|-> <name to the end of the line>
         *     WIFIUSB <vid:pid> <name to the end of the line>
         *     WIFIDRV <vid:pid> <module> <chip> <name to the end of the line>
         *
         * null: none of them (an engine without the command, or an error).
         */
        fun parse(output: String): WifiIfaces? {
            var found = false
            var r = WifiIfaces()
            for (raw in output.lineSequence()) {
                val line = raw.trim()
                val p = line.split(' ', limit = 8)
                fun opt(i: Int) = p.getOrNull(i)?.trim()?.takeIf { it.isNotEmpty() && it != "-" }
                when (p[0]) {
                    "BUILTIN" -> {
                        val name = opt(1) ?: continue
                        r = r.copy(builtIn = name, alongside = flag(opt(2)))
                    }
                    "WIFIIF" -> {
                        val name = opt(1) ?: continue
                        val kind = opt(2)
                        if (kind != "usb" && kind != "builtin") continue
                        r = r.copy(ifaces = r.ifaces + WifiIface(
                            name = name, usb = kind == "usb", mac = opt(3)?.let { Mac.normalize(it) }, canHost = flag(opt(4)),
                            driver = opt(5), usbId = opt(6), product = opt(7),
                        ))
                    }
                    "WIFIUSB" -> {
                        val id = opt(1) ?: continue
                        r = r.copy(driverless = r.driverless + DriverlessAdapter(id, line.split(' ', limit = 3).getOrNull(2)?.trim()?.ifEmpty { null }))
                    }
                    "WIFIDRV" -> {
                        val id = opt(1) ?: continue
                        val module = opt(2) ?: continue
                        val name = line.split(' ', limit = 5).getOrNull(4)?.trim()?.ifEmpty { null }
                        r = r.copy(loadable = r.loadable + LoadableAdapter(id, module, opt(3) ?: module, name))
                    }
                    else -> continue
                }
                found = true
            }
            return r.takeIf { found }
        }

        private fun flag(s: String?): Boolean? = when (s) {
            "1" -> true
            "0" -> false
            else -> null
        }
    }
}
