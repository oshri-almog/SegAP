package com.oshri.multihotspot

import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.engine.EngineMode
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.ProfileEdit
import com.oshri.multihotspot.model.asProfile
import com.oshri.multihotspot.model.syncedProfiles
import com.oshri.multihotspot.model.withSettingsOf
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Hotspot tab's editor: chips only choose what is edited; switching tabs never invents unsaved changes. */
class ProfileEditTest {

    private val base = HotspotConfig.default().copy(engineMode = EngineMode.AUTO).syncedProfiles()
    private val home = base.profiles.first()
    private val travel = base.asProfile("p2", "Travel").copy(ssid = "Travel", channel = 11, engineMode = EngineMode.SHIZUKU)
    private val two = base.copy(profiles = base.profiles + travel)

    @Test fun profilePutInUseElsewhereIsNotAnUnsavedChange() {
        // The tab was left editing Home (no edits); then Travel was chosen in the Status tab and the hotspot started.
        val left = ProfileEdit.start(home, home.id)
        val now = two.withSettingsOf(travel).syncedProfiles()
        val back = left.reconciled(now)
        assertFalse(back.dirty)
        assertEquals("p2", back.draft.id)
        assertEquals(travel, back.draft)
    }

    @Test fun editingAnotherProfileDoesNotChangeTheOneInUse() {
        // Chip: edit Travel while Home is in use; the editor stays on Travel.
        val e = ProfileEdit.start(travel, home.id).reconciled(two)
        assertEquals("p2", e.draft.id)
        assertEquals(home.id, two.activeProfile)
    }

    @Test fun unsavedEditsSurviveAProfileSwitchElsewhere() {
        val edited = ProfileEdit.start(home, home.id).let { it.copy(draft = it.draft.copy(ssid = "New name")) }
        val now = two.withSettingsOf(travel).syncedProfiles()
        val back = edited.reconciled(now)
        assertTrue(back.dirty)
        assertEquals("New name", back.draft.ssid)
        // Seen: no jump to Travel after Discard either.
        assertEquals("p2", back.lastInUse)
        val discarded = back.copy(draft = back.base).reconciled(now)
        assertEquals(home.id, discarded.draft.id)
    }

    @Test fun savedEditsAreNotUnsavedChanges() {
        // Travel edited (channel 6) and saved, but the editor's starting point still holds channel 11; then another
        // profile is put in use: the tab must follow it without a Save / Discard bar.
        val edited = ProfileEdit.start(travel, home.id).let { it.copy(draft = it.draft.copy(channel = 6)) }
        val saved = two.copy(profiles = two.profiles.map { if (it.id == "p2") it.copy(channel = 6) else it })
        val afterSave = edited.reconciled(saved)
        assertFalse(afterSave.dirty)
        val now = saved.withSettingsOf(saved.profiles.first { it.id == "p2" }).syncedProfiles()
        val back = edited.reconciled(now)
        assertFalse(back.dirty)
        assertEquals("p2", back.draft.id)
    }

    @Test fun followsSavesAndRenames() {
        val e = ProfileEdit.start(travel, home.id)
        val renamed = two.copy(profiles = two.profiles.map { if (it.id == "p2") it.copy(name = "Trip") else it })
        assertEquals("Trip", e.reconciled(renamed).draft.name)
        assertFalse(e.reconciled(renamed).dirty)
    }

    @Test fun deletedProfileFallsBackToTheOneInUse() {
        val e = ProfileEdit.start(travel, home.id)
        assertEquals(home.id, e.reconciled(base).draft.id)
    }

    @Test fun nothingChangedKeepsTheSameState() {
        val e = ProfileEdit.start(home, home.id)
        assertSame(e, e.reconciled(two))
    }

    @Test fun profileJsonRoundTrip() {
        assertEquals(travel, ConfigStore.profileFromJson(ConfigStore.profileToJson(travel)))
        assertEquals(home, ConfigStore.profileFromJson(ConfigStore.profileToJson(home)))
    }
}
