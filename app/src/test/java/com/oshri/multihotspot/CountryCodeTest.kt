package com.oshri.multihotspot

import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.engine.CountryCode
import com.oshri.multihotspot.model.HotspotConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Wi-Fi country as the device says it. */
class CountryCodeTest {

    @Test fun androidsCommand() {
        assertEquals("IL", CountryCode.fromCommand("Wifi Country Code = IL"))
        assertNull(CountryCode.fromCommand("Wifi Country Code = null"))
        // Android 10 prints its help instead.
        assertNull(CountryCode.fromCommand("Unknown command: get-country-code\nWi-Fi (wifi) commands:\n  help"))
    }

    @Test fun whatTheDeviceSays() {
        val all = "mDefaultCountryCode: US\nmDriverCountryCode: IL\nmTelephonyCountryCode: DE\nnetwork=fr\nboot=GB"
        assertEquals("IL", CountryCode.fromDevice(all))
        assertEquals("DE", CountryCode.fromDevice(all.replace("mDriverCountryCode: IL", "mDriverCountryCode: null")))
        // Wi-Fi off: the mobile network's country goes before the device's default.
        assertEquals("FR", CountryCode.fromDevice("mDefaultCountryCode: US\nmDriverCountryCode: null\nmTelephonyCountryCode: null\nnetwork=,fr\nboot=GB"))
        assertEquals("US", CountryCode.fromDevice("mDefaultCountryCode: US\nnetwork=\nboot=GB"))
        assertEquals("GB", CountryCode.fromDevice("network=,\nboot=GB"))
        // Android 12's lines around it.
        assertEquals("IL", CountryCode.fromDevice("mRevertCountryCodeOnCellularLoss: false\nDefaultCountryCode(config store): IL\n  mDriverCountryCode: IL\nnetwork=il\nboot="))
    }

    @Test fun nothingIsGuessed() {
        assertNull(CountryCode.fromDevice(""))
        assertNull(CountryCode.fromDevice("mDriverCountryCode: 00\nmTelephonyCountryCode: XX\nmDefaultCountryCode: null\nnetwork=\nboot="))
        val c = HotspotConfig.default()
        assertFalse("country_code" in ConfigWriter.hostapdConf(c, null))
        assertTrue("country_code=IL\n" in ConfigWriter.hostapdConf(c, "IL"))
    }
}
