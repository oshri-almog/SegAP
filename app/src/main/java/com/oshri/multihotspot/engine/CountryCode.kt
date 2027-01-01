package com.oshri.multihotspot.engine

/**
 * The Wi-Fi country this device is set to, never chosen by SegAP or the user. When the device doesn't say, hostapd gets
 * none (ConfigWriter.hostapdConf) and the driver keeps the rules it has: a guess could allow channels that are illegal
 * where the device is.
 */
object CountryCode {

    /** Android 11+ ("cmd wifi" of Android 10 has no such command). */
    const val ASK = "cmd wifi get-country-code"

    /** What Android's Wi-Fi service, the mobile network and the bootloader say: Android 10, where [ASK] isn't there. */
    const val LOOK = "dumpsys -t 8 wifi 2>/dev/null | grep -i 'CountryCode'; " +
        "echo \"network=\$(getprop gsm.operator.iso-country)\"; echo \"boot=\$(getprop ro.boot.wificountrycode)\""

    /** [ASK]'s answer: "Wifi Country Code = IL". */
    fun fromCommand(output: String): String? {
        if (!output.contains("Country Code", ignoreCase = true)) return null
        return Regex("\\b([A-Z]{2})\\b").find(output.substringAfterLast("="))?.groupValues?.get(1)
    }

    /**
     * [LOOK]'s answer, in the order Android itself goes by: what the driver uses now, the country of the mobile network,
     * then the device's default. "null", "00" (the world) and Android's "XX" say nothing.
     */
    fun fromDevice(output: String): String? {
        val lines = output.lines().map { it.trim() }
        fun value(key: String): String? = lines.firstOrNull { it.startsWith(key) }?.removePrefix(key)
        // One country per SIM: "il,", ",il".
        val network = value("network=")?.split(',')?.firstNotNullOfOrNull { code(it) }
        return code(value("mDriverCountryCode:")) ?: code(value("mTelephonyCountryCode:")) ?: network
            ?: code(value("mDefaultCountryCode:")) ?: code(value("boot="))
    }

    private fun code(text: String?): String? =
        text?.trim()?.uppercase(java.util.Locale.ROOT)?.takeIf { it.matches(Regex("^[A-Z]{2}$")) && it != "XX" && it != "ZZ" }
}
