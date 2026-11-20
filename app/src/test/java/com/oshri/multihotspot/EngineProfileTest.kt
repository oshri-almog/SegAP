package com.oshri.multihotspot

import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.engine.EngineMode
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.asProfile
import com.oshri.multihotspot.model.normalized
import com.oshri.multihotspot.model.shizukuView
import com.oshri.multihotspot.model.syncedProfiles
import com.oshri.multihotspot.model.withSettingsOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The engine (Automatic / Root only / Shizuku only) is chosen per profile. */
class EngineProfileTest {

    private val base = HotspotConfig.default().copy(engineMode = EngineMode.AUTO).syncedProfiles()

    @Test fun eachProfileKeepsItsEngine() {
        val phone = base.asProfile("p2", "Phone hotspot").copy(engineMode = EngineMode.SHIZUKU)
        val two = base.copy(profiles = base.profiles + phone)

        // Choosing Shizuku for the new profile changes only that profile.
        val onPhone = two.withSettingsOf(phone).syncedProfiles()
        assertEquals(EngineMode.SHIZUKU, onPhone.engineMode)
        assertEquals(EngineMode.AUTO, onPhone.profiles.first { it.id == "p1" }.engineMode)

        // Changing the engine of the profile in use is saved in that profile only.
        val rootOnly = onPhone.copy(engineMode = EngineMode.ROOT).syncedProfiles()
        assertEquals(EngineMode.ROOT, rootOnly.profiles.first { it.id == "p2" }.engineMode)
        assertEquals(EngineMode.AUTO, rootOnly.profiles.first { it.id == "p1" }.engineMode)

        // Back to the first profile: its own engine again.
        val back = rootOnly.withSettingsOf(rootOnly.profiles.first { it.id == "p1" }).syncedProfiles()
        assertEquals(EngineMode.AUTO, back.engineMode)
    }

    @Test fun savedAndLoaded() {
        val c = base.copy(profiles = base.profiles + base.asProfile("p2", "Phone").copy(engineMode = EngineMode.SHIZUKU))
        assertEquals(c, ConfigStore.fromJson(ConfigStore.toJson(c)))
        // Configs from before per-profile engines: none stored (the app fills in the old app-wide choice).
        val old = ConfigStore.toJson(c).apply {
            remove("engineMode")
            getJSONArray("profiles").getJSONObject(0).remove("engineMode")
        }
        val back = ConfigStore.fromJson(old)
        assertNull(back.engineMode)
        assertNull(back.profiles.first().engineMode)
    }

    @Test fun engineChoiceNeedsNoApply() {
        val shizuku = base.copy(engineMode = EngineMode.SHIZUKU)
        assertEquals(base.normalized(), shizuku.normalized())
        assertEquals(base.shizukuView(), shizuku.shizukuView())
    }
}
