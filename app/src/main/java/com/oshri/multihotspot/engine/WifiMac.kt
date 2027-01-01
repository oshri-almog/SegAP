package com.oshri.multihotspot.engine

/**
 * The phone's factory Wi-Fi MAC, as "mh_engine.sh wifi-mac" finds it (root): one "<source> <value>" line per place it
 * may be kept, the most reliable first - Samsung's EFS copy (/efs/wifi/.mac.info), the bootloader's property
 * (ro.boot.wifimacaddr), Qualcomm's persist file, wlan0 itself. wlan0 has a randomized address while it is connected
 * to a network that uses a private MAC (Android's default since 10), and some of the others can hold a placeholder:
 * only a real, globally administered unicast MAC counts. The management server names the phone's Tailscale machines
 * with its last four hex digits (server/NODE-NAMING.md).
 */
object WifiMac {

    /** The first usable MAC of [output], lowercase with colons; null when none is. */
    fun parse(output: String): String? = output.lineSequence()
        .map { it.trim() }
        .filter { it.isNotEmpty() }
        .mapNotNull { line -> normalize(line.substringAfter(' ', "")) }
        .firstOrNull()

    /**
     * [text] ("aa:bb:cc:dd:ee:ff", "AA-BB-...", "aabbccddeeff") as "aa:bb:cc:dd:ee:ff" if it is a usable MAC: not
     * locally administered (randomized), not multicast, not all zeros or all ones.
     */
    fun normalize(text: String): String? {
        val hex = text.trim().lowercase().replace(":", "").replace("-", "")
        if (!hex.matches(Regex("^[0-9a-f]{12}$"))) return null
        if (hex == "000000000000" || hex == "ffffffffffff") return null
        val first = hex.substring(0, 2).toInt(16)
        if (first and 0x02 != 0 || first and 0x01 != 0) return null
        return hex.chunked(2).joinToString(":")
    }
}
