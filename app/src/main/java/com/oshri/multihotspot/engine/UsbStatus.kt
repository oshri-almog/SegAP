package com.oshri.multihotspot.engine

import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.Mac
import com.oshri.multihotspot.model.UsbLink

/**
 * An RC32 the engine sees on USB, configured or not. [pid] "4071" = HaLowRouter with USB networking on ([iface] is
 * its network interface); "1001" = the ESP32-S3's own USB serial device: USB networking off, or a flashing or safe
 * mode boot (only [tty], the serial console, is there); "0104" = a small board that runs SegAP itself ([linux]).
 */
data class UsbDevice(
    /** 12 uppercase hex: the board's factory STA MAC, the same in every USB mode (the key of [UsbLink.serial]). */
    val serial: String,
    val iface: String?,
    /** MAC of the phone's side of the link (lowercase); the RC32 lists it among its own clients. */
    val hostMac: String?,
    /** Firmware version from the USB descriptor, e.g. "1.5.0". */
    val fw: String?,
    val pid: String,
    val tty: String?,
    /** [linux]: which plug-in this is; another one each time it is plugged in (a change of its role plugs it in anew). */
    val plug: String? = null,
) {
    /**
     * A board that runs SegAP on Linux (Raspberry Pi, MangoPi: [com.oshri.multihotspot.rc32.LinuxBoard]), not an RC32.
     * It has a network interface in every role: without [iface] this phone has no driver for it.
     */
    val linux: Boolean get() = pid == PID_LINUX

    /** The board is up with USB networking (else: USB networking off, or flashing/safe mode). */
    val networking: Boolean get() = pid == PID_NETWORK || linux

    companion object {
        const val PID_NETWORK = "4071"
        const val PID_SERIAL = "1001"
        const val PID_LINUX = "0104"
    }
}

/**
 * The engine's view of one configured link. [state]: stopped (the USB part isn't running), absent (not plugged in),
 * starting, up, noaddr (rc32 link waiting for a DHCP lease), error. [reason] says why, e.g. no_peer_wrong_mode,
 * no_lease_wrong_mode, subnet_conflict, no_dhcp_client.
 */
data class UsbLinkStatus(
    val id: String,
    val state: String,
    val iface: String?,
    /** The phone's address on the link (a phone link's gateway, or an rc32 link's lease). */
    val ip: String?,
    /** The RC32's address on the link: where its web pages and API are. */
    val peer: String?,
    val prefix: Int?,
    /** Internet source health (rc32 links that are one); null = not probed. */
    val inetOk: Boolean?,
    /** The routing table of an rc32 link (610xx): the hotspot's upstream names it while the RC32 is its internet. */
    val table: String?,
    val reason: String?,
    /**
     * The subnets the engine installed routes for (the link's own subnet and the networks behind the RC32 that don't
     * clash with the phone's), as CIDRs; null when the engine didn't say (an older engine, or the link isn't routed).
     */
    val routed: List<String>? = null,
) {
    val up: Boolean get() = state == "up"
}

/** Output of "mh_engine.sh usb status". */
data class UsbStatus(
    /** The USB part's loop runs. */
    val running: Boolean = false,
    val devices: List<UsbDevice> = emptyList(),
    val links: List<UsbLinkStatus> = emptyList(),
    /** The last lines of the USB part's log. */
    val log: List<String> = emptyList(),
) {
    fun link(id: String): UsbLinkStatus? = links.firstOrNull { it.id == id }

    fun device(serial: String): UsbDevice? {
        val s = UsbLink.normalizeSerial(serial) ?: return null
        return devices.firstOrNull { it.serial == s }
    }

    companion object {
        /**
         * Reads the line protocol:
         *
         *     USB=1|0
         *     USBDEV <serial> <iface|-> <hostmac|-> <fw|-> <pid 4071|1001|0104> <tty|-> [<plug>]
         *     USBLINK <id> <state> <iface|-> <ip|-> <peer|-> <prefix|-> <inet 1|0|-> <table|-> <reason|-> <routed csv|->
         *     USBLOG <line>
         *
         * Unknown lines and lines too short to mean anything are ignored, and missing trailing fields read as
         * unknown, so an older or newer engine's output still parses.
         */
        fun parse(text: String): UsbStatus {
            var running = false
            val devices = mutableListOf<UsbDevice>()
            val links = mutableListOf<UsbLinkStatus>()
            val log = mutableListOf<String>()
            for (raw in text.lineSequence()) {
                val line = raw.trimEnd()
                val p = line.trim().split(Regex("\\s+"))
                fun opt(i: Int) = p.getOrNull(i)?.takeIf { it != "-" && it.isNotEmpty() }
                when {
                    line.startsWith("USB=") -> running = line.substringAfter('=').trim() == "1"
                    line.startsWith("USBDEV ") -> {
                        val serial = UsbLink.normalizeSerial(p.getOrElse(1) { "" }) ?: continue
                        val pid = opt(5) ?: continue
                        devices += UsbDevice(
                            serial = serial, iface = opt(2), hostMac = opt(3)?.let { Mac.normalize(it) ?: it.lowercase() },
                            fw = opt(4), pid = pid, tty = opt(6), plug = opt(7),
                        )
                    }
                    line.startsWith("USBLINK ") -> {
                        val id = opt(1) ?: continue
                        val state = opt(2) ?: continue
                        links += UsbLinkStatus(
                            id = id, state = state, iface = opt(3), ip = opt(4), peer = opt(5),
                            prefix = opt(6)?.toIntOrNull(),
                            inetOk = when (opt(7)) { "1" -> true; "0" -> false; else -> null },
                            table = opt(8), reason = opt(9),
                            routed = opt(10)?.split(',')?.map { it.trim() }?.filter { Ipv4.parseCidr(it) != null },
                        )
                    }
                    line.startsWith("USBLOG ") -> line.removePrefix("USBLOG ").takeIf { it.isNotBlank() }?.let { log += it }
                }
            }
            return UsbStatus(running, devices, links, log)
        }
    }
}
