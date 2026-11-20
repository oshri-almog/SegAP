package com.oshri.multihotspot.model

/**
 * The Hotspot tab's editor: [draft] is the profile being edited with the user's edits, [base] the saved profile
 * those edits started from, [lastInUse] the profile in use the editor last saw. Kept across tab switches, so it is
 * checked against the saved config with [reconciled] before use.
 */
data class ProfileEdit(val draft: HotspotProfile, val base: HotspotProfile, val lastInUse: String) {
    val dirty: Boolean get() = draft != base

    /**
     * In step with [config], never discarding the user's own edits:
     * - another profile was put in use (Status tab, widget): edit that one, unless there are unsaved edits;
     * - the edited profile was deleted: edit the one in use;
     * - the edited profile was saved or renamed elsewhere (no unsaved edits): load the saved version.
     */
    fun reconciled(config: HotspotConfig): ProfileEdit {
        val inUse = config.profiles.firstOrNull { it.id == config.activeProfile } ?: config.profiles.first()
        val saved = config.profiles.firstOrNull { it.id == draft.id }
        // Nothing to lose: no edits, or the edits are what is saved now (e.g. just saved).
        val clean = !dirty || (saved != null && draft.copy(name = saved.name) == saved)
        return when {
            config.activeProfile != lastInUse ->
                if (clean || saved == null) start(inUse, config.activeProfile) else copy(lastInUse = config.activeProfile)
            saved == null -> start(inUse, lastInUse)
            clean && (saved != base || draft != saved) -> start(saved, lastInUse)
            else -> this
        }
    }

    companion object {
        fun start(p: HotspotProfile, inUse: String) = ProfileEdit(p, p, inUse)
    }
}
