package com.oshri.multihotspot

import android.content.Context
import android.content.Intent
import android.hardware.usb.UsbManager
import android.os.Process
import android.os.SystemClock
import androidx.core.content.ContextCompat
import androidx.core.content.IntentCompat
import com.oshri.multihotspot.data.ConfigStore
import com.oshri.multihotspot.data.Prefs
import com.oshri.multihotspot.engine.AclConf
import com.oshri.multihotspot.engine.BackendKind
import com.oshri.multihotspot.engine.Capabilities
import com.oshri.multihotspot.engine.ConfigWriter
import com.oshri.multihotspot.engine.Engine
import com.oshri.multihotspot.engine.EngineChoice
import com.oshri.multihotspot.engine.EngineMode
import com.oshri.multihotspot.engine.HotspotBackend
import com.oshri.multihotspot.engine.RootBackend
import com.oshri.multihotspot.engine.RootCheckOnce
import com.oshri.multihotspot.engine.RootShell
import com.oshri.multihotspot.engine.ShizukuBackend
import com.oshri.multihotspot.engine.ShizukuSupport
import com.oshri.multihotspot.engine.TailscalePackage
import com.oshri.multihotspot.engine.UsbDevice
import com.oshri.multihotspot.engine.UsbStatus
import com.oshri.multihotspot.engine.WifiIfaces
import com.oshri.multihotspot.mgmt.MgmtAgent
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.model.EngineStatus
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.HotspotProfile
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.ShizukuConfigPrint
import com.oshri.multihotspot.model.TailscaleInstance
import com.oshri.multihotspot.model.UsbLink
import com.oshri.multihotspot.model.UsbLinkMode
import com.oshri.multihotspot.model.Validation
import com.oshri.multihotspot.model.active
import com.oshri.multihotspot.model.nextProfileId
import com.oshri.multihotspot.model.normalized
import com.oshri.multihotspot.model.shizukuNetwork
import com.oshri.multihotspot.model.shizukuView
import com.oshri.multihotspot.model.suggestUsbLink
import com.oshri.multihotspot.model.syncedProfiles
import com.oshri.multihotspot.model.tookOnlyWifi
import com.oshri.multihotspot.model.withSettingsOf
import com.oshri.multihotspot.rc32.ConsoleReply
import com.oshri.multihotspot.rc32.LinuxBoard
import com.oshri.multihotspot.rc32.LinuxBoards
import com.oshri.multihotspot.rc32.Rc32ConfigChange
import com.oshri.multihotspot.rc32.Rc32Events
import com.oshri.multihotspot.rc32.Rc32Manager
import com.oshri.multihotspot.rc32.Rc32Prepare
import com.oshri.multihotspot.rc32.Rc32Status
import com.oshri.multihotspot.rc32.UsbOps
import com.oshri.multihotspot.service.HotspotService
import com.oshri.multihotspot.widget.HotspotWidget
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import rikka.shizuku.Shizuku
import java.io.File

/** App-wide state: saved config, engine status, start/stop. */
object HotspotController {

    private lateinit var appContext: Context
    private lateinit var store: ConfigStore
    private lateinit var appliedStore: ConfigStore
    private lateinit var attemptedStore: ConfigStore
    private lateinit var prefs: Prefs
    private lateinit var engine: Engine
    private lateinit var rootBackend: RootBackend
    private lateinit var shizukuBackend: ShizukuBackend
    private val opLock = Mutex()

    /** Start/stop must finish even if the screen that triggered them goes away (back, rotation, navigation). */
    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private val _config = MutableStateFlow(HotspotConfig.default())
    val config: StateFlow<HotspotConfig> = _config.asStateFlow()

    /** Config the running engine was started with (null when stopped or started outside the app). */
    private val _applied = MutableStateFlow<HotspotConfig?>(null)
    val applied: StateFlow<HotspotConfig?> = _applied.asStateFlow()

    private val _status = MutableStateFlow(EngineStatus())
    val status: StateFlow<EngineStatus> = _status.asStateFlow()

    private val _busy = MutableStateFlow<String?>(null)
    /** Non-null while starting/stopping: what is happening. */
    val busy: StateFlow<String?> = _busy.asStateFlow()

    private val _error = MutableStateFlow<String?>(null)
    val error: StateFlow<String?> = _error.asStateFlow()

    private val _root = MutableStateFlow<Boolean?>(null)
    val rootAvailable: StateFlow<Boolean?> = _root.asStateFlow()

    private val _engineMode = MutableStateFlow(EngineMode.AUTO)
    /** Which engine the user wants (Automatic = root when available, Shizuku otherwise). */
    val engineMode: StateFlow<EngineMode> = _engineMode.asStateFlow()

    private val _backend = MutableStateFlow<BackendKind?>(null)
    /** The engine in use; null = neither root nor Shizuku is available (yet). */
    val backend: StateFlow<BackendKind?> = _backend.asStateFlow()

    private val _shizuku = MutableStateFlow(ShizukuSupport.State.NOT_INSTALLED)
    val shizukuState: StateFlow<ShizukuSupport.State> = _shizuku.asStateFlow()

    private val _owner = MutableStateFlow<BackendKind?>(null)
    /** The engine that started the hotspot and hasn't reported it off yet (see [Prefs.owner]). */
    val owner: StateFlow<BackendKind?> = _owner.asStateFlow()

    /** Whether the engine choice is locked: something is starting/stopping, or an engine within reach owns the hotspot. */
    fun engineLocked(owner: BackendKind?, shizuku: ShizukuSupport.State, busy: String?): Boolean =
        busy != null || (owner != null && !(owner == BackendKind.SHIZUKU && shizuku != ShizukuSupport.State.READY))

    private val _engineChecked = MutableStateFlow(false)
    /** False until the first look for root/Shizuku has finished (so the UI doesn't flash "no engine"). */
    val engineChecked: StateFlow<Boolean> = _engineChecked.asStateFlow()

    /** What the engine in use can do; the UI greys out the rest. */
    val capabilities: StateFlow<Capabilities> = combine(_backend, _status) { kind, s ->
        when (kind) {
            BackendKind.ROOT -> Capabilities.ROOT
            BackendKind.SHIZUKU -> Capabilities.shizuku(s.phoneHotspot)
            null -> Capabilities.NONE
        }
    }.stateIn(appScope, SharingStarted.Eagerly, Capabilities.NONE)

    /** What this phone's own hotspot supports, as last seen through Shizuku (status only has it while Shizuku is used). */
    @Volatile private var lastPhoneSupport: com.oshri.multihotspot.model.PhoneHotspotSupport? = null

    /**
     * What a profile using engine [mode] can do (the Hotspot tab greys out the rest while editing it): the engine
     * it would run on now. [status]: the current status (for the phone hotspot's features).
     */
    fun capabilitiesFor(mode: EngineMode?, status: EngineStatus): Capabilities {
        status.phoneHotspot?.let { lastPhoneSupport = it }
        val kind = when (mode) {
            EngineMode.ROOT -> BackendKind.ROOT
            EngineMode.SHIZUKU -> BackendKind.SHIZUKU
            else -> engineFor(EngineMode.AUTO) ?: _backend.value
        }
        return when (kind) {
            BackendKind.ROOT -> Capabilities.ROOT
            BackendKind.SHIZUKU -> Capabilities.shizuku(status.phoneHotspot ?: lastPhoneSupport)
            null -> Capabilities.NONE
        }
    }

    fun init(context: Context) {
        if (::appContext.isInitialized) return
        appContext = context.applicationContext
        store = ConfigStore(File(appContext.filesDir, "config.json"))
        appliedStore = ConfigStore(File(appContext.filesDir, "applied.json"))
        attemptedStore = ConfigStore(File(appContext.filesDir, "attempted.json"))
        prefs = Prefs(appContext)
        engine = Engine(appContext)
        wifiMac = runCatching { wifiMacFile().takeIf { it.exists() }?.readText()?.let { com.oshri.multihotspot.engine.WifiMac.normalize(it) } }.getOrNull()
        rootBackend = RootBackend(engine)
        shizukuBackend = ShizukuBackend(appContext)
        Rc32Manager.init(appContext)
        LinuxBoards.init(appContext)
        // Configs from before profiles get a "Default" profile holding their settings.
        _config.value = withEngineModes(store.load().syncedProfiles())
        _engineMode.value = _config.value.engineMode ?: EngineMode.AUTO
        _owner.value = prefs.owner
        // Shizuku hands over its binder asynchronously (and again after it restarts).
        // Off screen (the management agent keeps the process): no su beyond the process's one check (see refresh).
        Shizuku.addBinderReceivedListenerSticky { _shizuku.value = ShizukuSupport.state(appContext); appScope.launch { refresh(probeRoot = appVisible) } }
        Shizuku.addBinderDeadListener { _shizuku.value = ShizukuSupport.state(appContext) }
        HotspotWidget.observe(appContext, appScope)
    }

    /** Saves [newConfig]; the active profile always takes the hotspot settings saved with it. */
    fun updateConfig(newConfig: HotspotConfig) {
        val c = newConfig.syncedProfiles()
        _config.value = c
        _engineMode.value = c.engineMode ?: EngineMode.AUTO
        store.save(c)
        // USB links apply live (never with Apply): a link change, or access to a link, reaches the engine now. So does
        // the access policy (a new share, or a link it names changed).
        appScope.launch {
            syncUsb(wait = true)
            syncAcl(wait = true)
        }
    }

    /**
     * Engines are chosen per profile since 1.3; before, one choice applied to everything (kept in [Prefs]). Profiles
     * saved without one get that old choice.
     */
    private fun withEngineModes(c: HotspotConfig): HotspotConfig {
        if (c.engineMode != null && c.profiles.all { it.engineMode != null }) return c
        val old = prefs.engineMode
        val filled = c.copy(engineMode = c.engineMode ?: old, profiles = c.profiles.map { it.copy(engineMode = it.engineMode ?: old) })
        store.save(filled)
        return filled
    }

    /** The engine [mode] would pick now (null: neither is available). */
    private fun engineFor(mode: EngineMode): BackendKind? = when (mode) {
        EngineMode.ROOT -> BackendKind.ROOT.takeIf { _root.value == true }
        EngineMode.SHIZUKU -> BackendKind.SHIZUKU.takeIf { _shizuku.value == ShizukuSupport.State.READY }
        EngineMode.AUTO -> if (_root.value == true) BackendKind.ROOT
            else BackendKind.SHIZUKU.takeIf { _shizuku.value == ShizukuSupport.State.READY }
    }

    private fun applyIfRunning() {
        if (_status.value.onOrComingBack) startAsync()
    }

    /**
     * Switches a network on or off; while the hotspot runs it applies at once (the hotspot restarts, so devices
     * reconnect). Returns why it can't, or null.
     */
    fun setNetworkEnabled(groupId: String, on: Boolean): String? {
        val c = _config.value
        val g = c.group(groupId) ?: return "That network no longer exists"
        if (g.enabled == on) return null
        if (_busy.value != null) return "Wait until the hotspot has finished ${_busy.value?.trimEnd('.')?.lowercase()}"
        if (!on && c.groups.count { it.enabled } == 1) return "At least one network has to stay on"
        updateConfig(c.copy(groups = c.groups.map { if (it.id == groupId) it.copy(enabled = on) else it }))
        applyIfRunning()
        return null
    }

    /** Makes profile [id]'s hotspot settings the ones in use; while the hotspot runs it restarts with them. */
    fun selectProfile(id: String): String? {
        val c = _config.value
        val p = c.profiles.firstOrNull { it.id == id } ?: return "That profile no longer exists"
        if (c.activeProfile == id) return null
        if (_busy.value != null) return "Wait until the hotspot has finished ${_busy.value?.trimEnd('.')?.lowercase()}"
        val running = _status.value.onOrComingBack
        val runningOn = _owner.value
        updateConfig(c.syncedProfiles().withSettingsOf(p))
        followProfileEngine(running, runningOn, p, applyNow = true)
        return null
    }

    /**
     * After the profile in use changed (another profile, or another engine for it): a running hotspot on another
     * engine moves to the profile's engine; [applyNow] also applies changed settings at once. Off: the next start
     * uses the profile's engine; show what it can do now.
     */
    private fun followProfileEngine(running: Boolean, runningOn: BackendKind?, p: HotspotProfile, applyNow: Boolean) {
        val wanted = engineFor(p.engineMode ?: EngineMode.AUTO)
        when {
            running && runningOn != null && wanted != runningOn -> appScope.launch {
                stop()
                start()
            }
            running && applyNow -> applyIfRunning()
            running -> Unit
            else -> appScope.launch { refresh() }
        }
    }

    /**
     * Saves a profile edited in the Hotspot tab. Editing never changes which profile is in use (that is chosen in the
     * Status tab or the widget). Saving the profile in use takes effect like any settings change (Apply changes);
     * a new engine for it moves a running hotspot to that engine at once.
     * @return null, or why it couldn't be saved.
     */
    fun saveProfile(p: HotspotProfile): String? {
        val c = _config.value.syncedProfiles()
        val old = c.profiles.firstOrNull { it.id == p.id } ?: return "That profile no longer exists"
        val saved = p.copy(name = old.name)
        if (c.activeProfile != p.id) {
            updateConfig(c.copy(profiles = c.profiles.map { if (it.id == p.id) saved else it }))
            return null
        }
        if (saved.engineMode == old.engineMode) {
            updateConfig(c.withSettingsOf(saved))
            return null
        }
        if (_busy.value != null) return "Wait until the hotspot has finished ${_busy.value?.trimEnd('.')?.lowercase()}"
        // The engine running the hotspot can't be reached any more (Shizuku stopped): forget that hotspot.
        if (_owner.value != null && ownerUnreachable()) forgetOwner()
        val running = _status.value.onOrComingBack
        val runningOn = _owner.value
        updateConfig(c.withSettingsOf(saved))
        forgetNoRoot()
        followProfileEngine(running, runningOn, saved, applyNow = false)
        return null
    }

    /**
     * Saves a whole config the management server sent (config.put) as the app's editors save its parts. The agent has
     * refused what only the app's own steps change: a USB link's direction ([setUsbLinkDirection]), a new engine for
     * the profile in use while an engine owns the hotspot, and any USB link change without root ([rootForRequest]).
     * A new engine otherwise is followed as in [saveProfile] (an owner out of reach is dropped, a stale "no root"
     * forgotten); a phone-is-the-router link whose addressing changed has it written into its plugged-in RC32, as in
     * [saveUsbLink], and a new link's board that runs SegAP itself is told its role, as in [addUsbLink] (the USB part's
     * status is read first if root was only just found). The hotspot's own settings wait for Apply.
     */
    suspend fun saveFromServer(newConfig: HotspotConfig) {
        val old = _config.value
        val engineChanged = (newConfig.engineMode ?: EngineMode.AUTO) != (old.engineMode ?: EngineMode.AUTO)
        // The engine running the hotspot can't be reached any more (Shizuku stopped): forget that hotspot.
        if (engineChanged && _owner.value != null && ownerUnreachable()) forgetOwner()
        updateConfig(newConfig)
        if (engineChanged) {
            forgetNoRoot()
            appScope.launch { refresh(probeRoot = appVisible) }
        }
        val saved = _config.value
        if (UsbOps.linksToSetUp(old, saved, needsRole = { true }) { true }.isEmpty()) return
        // Which boards are plugged in: the USB part's status, read now if root was only just found (off screen).
        if (_usb.value == null && _root.value == true) refreshUsb()
        val usb = _usb.value
        UsbOps.linksToSetUp(old, saved, needsRole = ::linuxNeedsRole) { serial -> usb?.device(serial) != null }
            .forEach { id -> appScope.launch { setUpRc32(id, was = old.usbLink(id)) } }
    }

    /**
     * Root for a change the management server asked for that only root carries out (USB links): asked as a start
     * asks it (again while missing, at most every 30 s; 10 min while Shizuku can stand in), not only what is known.
     */
    suspend fun rootForRequest(): Boolean = rootOk()

    /** Would the hotspot, if running now on [runningOn], move to another engine for a profile using [mode]? */
    fun movesEngine(runningOn: BackendKind?, mode: EngineMode?): Boolean =
        runningOn != null && engineFor(mode ?: EngineMode.AUTO) != runningOn

    /** A new profile with the saved settings of [from]; the profile in use stays as it is. @return its id, or an error. */
    fun addProfile(name: String, from: HotspotProfile): Result<String> {
        val c = _config.value.syncedProfiles()
        Validation.profileName(name, c.profiles.map { it.name })?.let { return Result.failure(IllegalArgumentException(it)) }
        val source = c.profiles.firstOrNull { it.id == from.id } ?: from
        val p = source.copy(id = c.nextProfileId(), name = name.trim())
        updateConfig(c.copy(profiles = c.profiles + p))
        return Result.success(p.id)
    }

    fun renameProfile(id: String, name: String): String? {
        val c = _config.value
        Validation.profileName(name, c.profiles.filter { it.id != id }.map { it.name })?.let { return it }
        updateConfig(c.copy(profiles = c.profiles.map { if (it.id == id) it.copy(name = name.trim()) else it }))
        return null
    }

    /** Deletes a profile other than the one in use. */
    fun deleteProfile(id: String): String? {
        val c = _config.value
        if (c.activeProfile == id) return "Switch to another profile before deleting this one"
        updateConfig(c.copy(profiles = c.profiles.filter { it.id != id }))
        return null
    }

    fun clearError() { _error.value = null }

    /** Fire-and-forget versions for UI callbacks. */
    fun startAsync() {
        if (_busy.value == null) appScope.launch { start() }
    }

    fun stopAsync() {
        appScope.launch { stop() }
    }

    /**
     * Only while no engine owns a hotspot: switching under a running (or half-stopped) one would lose track of it.
     * Exception: the owner can't be reached (Shizuku stopped) - then the user may move on.
     */
    fun setEngineMode(mode: EngineMode) {
        if (_busy.value != null || (_owner.value != null && !ownerUnreachable())) return
        if (_owner.value != null) forgetOwner()
        // Saved with the profile in use (updateConfig keeps the active profile in step).
        updateConfig(_config.value.copy(engineMode = mode))
        forgetNoRoot()
        appScope.launch { refresh() }
    }

    /** The engine owning the hotspot is Shizuku, and Shizuku is gone (stopped, or its permission revoked). */
    private fun ownerUnreachable(): Boolean =
        _owner.value == BackendKind.SHIZUKU && _shizuku.value != ShizukuSupport.State.READY

    fun requestShizukuPermission() {
        ShizukuSupport.requestPermission { appScope.launch { refresh() } }
    }

    fun openShizuku(): Boolean = ShizukuSupport.launch(appContext)

    /**
     * Started from outside the app (the widget), the process may be new: Shizuku hands over its binder a moment
     * after start. Waits briefly for it when Shizuku may be the engine.
     */
    suspend fun awaitEngine(timeoutMs: Long = 4_000) {
        if (_engineMode.value != EngineMode.SHIZUKU && rootOk()) return
        if (!ShizukuSupport.installed(appContext)) return
        withTimeoutOrNull(timeoutMs) {
            while (ShizukuSupport.state(appContext) == ShizukuSupport.State.NOT_RUNNING) delay(100)
        }
        _shizuku.value = ShizukuSupport.state(appContext)
    }

    /** The app came to the foreground: root may have been granted or Shizuku started meanwhile. */
    suspend fun onVisible() {
        _shizuku.value = ShizukuSupport.state(appContext)
        // Automatic mode running on Shizuku without root: don't run su (a Magisk prompt or toast) every time.
        val onShizuku = _engineMode.value == EngineMode.AUTO && _root.value == false && _shizuku.value == ShizukuSupport.State.READY
        if (_engineMode.value != EngineMode.SHIZUKU && !onShizuku) checkRoot()
    }

    suspend fun checkRoot(): Boolean = RootShell.isAvailable().also { _root.value = it; lastRootCheck = SystemClock.elapsedRealtime() }

    private var lastRootCheck = 0L

    /** Off screen, root is asked once per process at most (the agent's reports, boot, the USB part's question). */
    private val rootCheck = RootCheckOnce(appScope) { checkRoot() }

    /** A "no root" from before may be stale now (another engine was chosen): forgotten, and may be asked once more. */
    private fun forgetNoRoot() {
        if (_root.value == true) return
        _root.value = null
        rootCheck.reopen()
    }

    /**
     * Root, checked again while it's missing at most every 30 s (10 min while Shizuku can stand in); each check runs su.
     * [probe] false (off screen): only what is known (see [refresh], which asks [rootCheck] first).
     */
    private suspend fun rootOk(probe: Boolean = true): Boolean {
        if (_root.value == true) return true
        if (!probe) return false
        val wait = if (_shizuku.value == ShizukuSupport.State.READY) 600_000 else 30_000
        if (_root.value == false && SystemClock.elapsedRealtime() - lastRootCheck < wait) return false
        return checkRoot()
    }

    /**
     * The engine to use now: the one starting/stopping or owning the hotspot, else per the user's choice.
     * [forStart]: the start itself is choosing - it must not just keep the engine in use before (that is for status
     * polls during a start or stop); after switching to a profile with another engine that would restart the old one.
     */
    private suspend fun chooseBackend(forStart: Boolean = false, probeRoot: Boolean = true): BackendKind? {
        val shz = ShizukuSupport.state(appContext).also { _shizuku.value = it }
        if (!forStart && (_busy.value != null || opLock.isLocked)) _backend.value?.let { return it }
        _owner.value?.let { owner ->
            // Without root nothing the root engine started can still run (e.g. rebooted without Magisk).
            if (owner == BackendKind.ROOT && !rootOk(probeRoot)) forgetOwner() else return owner
        }
        val ready = shz == ShizukuSupport.State.READY
        return when (_engineMode.value) {
            EngineMode.ROOT -> BackendKind.ROOT.takeIf { rootOk(probeRoot) }
            EngineMode.SHIZUKU -> BackendKind.SHIZUKU.takeIf { ready }
            EngineMode.AUTO -> if (rootOk(probeRoot)) BackendKind.ROOT else BackendKind.SHIZUKU.takeIf { ready }
        }
    }

    private fun setOwner(kind: BackendKind) {
        prefs.owner = kind
        _owner.value = kind
    }

    /** The hotspot is off (or out of reach for good): no engine owns it, and nothing is applied. */
    private fun forgetOwner() {
        prefs.owner = null
        _owner.value = null
        _applied.value = null
        appliedFile().delete()
    }

    private fun backendFor(kind: BackendKind): HotspotBackend = when (kind) {
        BackendKind.ROOT -> rootBackend
        BackendKind.SHIZUKU -> shizukuBackend
    }

    /** What has to be fixed before starting with [kind]. Shizuku runs the first network only: the rest needn't be valid. */
    fun problems(c: HotspotConfig, kind: BackendKind?): List<String> =
        Validation.forStart(c, shizuku = kind == BackendKind.SHIZUKU)

    /** Whether the running hotspot uses older settings than the saved ones (only what its engine uses counts). */
    fun needsApply(applied: HotspotConfig?, config: HotspotConfig, status: EngineStatus, kind: BackendKind?): Boolean =
        status.state == EngineState.RUNNING && when (kind) {
            BackendKind.SHIZUKU -> applied?.shizukuView() != config.shizukuView()
            else -> applied?.normalized() != config.normalized()
        }

    private val rates = com.oshri.multihotspot.model.RateTracker({ android.os.SystemClock.elapsedRealtime() })
    private var tailscaleGcDone = false

    /** When [refresh] last finished (elapsed ms, 0 = never): the management agent refreshes only what is stale. */
    @Volatile var lastRefreshAt = 0L
        private set

    /**
     * Reads the engine's status (and the USB part's). [probeRoot] false (the management agent while SegAP isn't on
     * screen): root is asked only by the process's one [rootCheck] (a "no" is never asked again: that would be a
     * Magisk toast every report); while the engine to read depends on a root answer still unknown, the engine status
     * stays as it was.
     */
    suspend fun refresh(probeRoot: Boolean = true) {
        if (!probeRoot && EngineChoice.needsRootAnswer(_root.value, _owner.value, _engineMode.value)) {
            rootCheck.ask(_root.value, busy = _busy.value != null)
        }
        if (probeRoot || !EngineChoice.needsRootAnswer(_root.value, _owner.value, _engineMode.value)) {
            val kind = chooseBackend(probeRoot = probeRoot)
            _backend.value = kind
            _engineChecked.value = true
            when (kind) {
                null -> _status.value = EngineStatus(state = EngineState.UNKNOWN)
                BackendKind.ROOT -> refreshRoot()
                BackendKind.SHIZUKU -> refreshShizuku()
            }
        }
        // Whatever engine the hotspot uses: USB links only need root.
        refreshUsb()
        ensureWifiMac()
        lastRefreshAt = SystemClock.elapsedRealtime()
    }

    private suspend fun refreshShizuku() {
        val raw = shizukuBackend.status(_config.value.shizukuNetwork()?.id ?: "g1")
        if (raw.state == EngineState.UNKNOWN && _owner.value == BackendKind.SHIZUKU) {
            // The hotspot may well still be on: say so instead of "off".
            _status.value = raw.copy(reason = "SegAP can't reach Shizuku. If the hotspot is still on, start Shizuku again, " +
                "or turn the hotspot off in Quick Settings.")
            return
        }
        val s = raw.copy(clients = rates.apply(raw.clients))
        _status.value = s
        // The phone's hotspot settings can be changed in Android's settings: then they're no longer SegAP's.
        val applied = _applied.value ?: appliedFile().takeIf { it.exists() }?.let { appliedStore.load() }
        if (s.state == EngineState.RUNNING && applied != null && s.liveConfigPrint.isNotEmpty() &&
            s.liveConfigPrint != ShizukuConfigPrint.of(applied) && !opLock.isLocked) {
            _applied.value = null
            appliedFile().delete()
        }
        trackApplied(s, BackendKind.SHIZUKU)
    }

    private suspend fun refreshRoot() {
        val raw = engine.status()
        val s = raw.copy(clients = rates.apply(raw.clients))
        _status.value = s
        // Once per app process: an editor that was open when the app died can't stop the instance it started.
        if (!tailscaleGcDone && s.state != EngineState.UNKNOWN) {
            tailscaleGcDone = true
            val known = _config.value.groups.map { it.id } + (appliedFile().takeIf { it.exists() }?.let { appliedStore.load() }?.groups?.map { it.id } ?: emptyList())
            if (s.tailscaleVersion.isNotBlank()) engine.tailscaleGc(known.distinct())
        }
        if (s.state == EngineState.RUNNING) {
            // The engine may run the last attempted config even though the app didn't see the start finish
            // (e.g. it timed out): trust the engine's fingerprint of the files it actually uses.
            if (_applied.value == null) _applied.value = appliedFile().takeIf { it.exists() }?.let { appliedStore.load() }
            val attempted = attemptedFile().takeIf { it.exists() }?.let { attemptedStore.load() }
            if (attempted != null && attempted != _applied.value && s.configSum.isNotEmpty() && s.configSum == engine.writtenConfigSum()) {
                _applied.value = attempted
                appliedStore.save(attempted)
            }
        }
        trackApplied(s, BackendKind.ROOT)
        rememberOnlyWifi(s)
    }

    /** For [onBoot]: whether a power cut now would leave the device without its Wi-Fi. */
    private fun rememberOnlyWifi(s: EngineStatus) {
        if (s.state == EngineState.UNKNOWN || s.state == EngineState.STARTING) return
        prefs.tookOnlyWifi = s.tookOnlyWifi(_applied.value ?: _config.value)
    }

    private fun trackApplied(s: EngineStatus, kind: BackendKind) {
        if (s.state == EngineState.RUNNING || s.state == EngineState.STARTING) {
            // Running but started outside SegAP (e.g. Quick Settings): this engine owns it now.
            if (_owner.value == null && _busy.value == null) setOwner(kind)
            if (_applied.value == null && s.state == EngineState.RUNNING) {
                _applied.value = appliedFile().takeIf { it.exists() }?.let { appliedStore.load() }
            }
            if (s.state == EngineState.RUNNING) ensureService()
            return
        }
        // Not while starting or stopping: a restart passes through "stopped".
        if (_busy.value != null || opLock.isLocked) return
        val off = s.state == EngineState.STOPPED ||
            (s.state == EngineState.FAILED && !(s.hostapdAlive || s.dhcpAlive || s.daemonAlive)) // root: leftovers to clean up
        if (off && _owner.value == kind) forgetOwner()
        else if (off) _applied.value = null
    }

    /** Validates, then (re)starts the engine with the current config. */
    suspend fun start(): Boolean {
        // Reject a second tap before suspending anywhere (busy is only touched on the main thread).
        if (_busy.value != null) return false
        _busy.value = if (_status.value.state == EngineState.RUNNING) "Applying changes..." else "Starting..."
        val ok = try {
            opLock.withLock { doStart() }
        } finally {
            _busy.value = null
        }
        // The USB part follows the networks the hotspot now runs (they are what it protects and lets reach links).
        if (ok) syncUsb(wait = true)
        // The start applied the access policy saved when it began; a share saved since goes in now.
        if (ok) {
            aclAppliedKnown = false
            syncAcl(wait = true)
        }
        return ok
    }

    /** Why there's no engine, and what to do. */
    fun noEngineMessage(): String = when (_engineMode.value) {
        EngineMode.ROOT -> "Root access is not available. Allow root for SegAP in Magisk (some phones only load Magisk " +
            "when booted through recovery: adb reboot recovery)."
        EngineMode.SHIZUKU -> "Shizuku isn't ready: ${_shizuku.value.message}"
        EngineMode.AUTO -> "SegAP needs root (Magisk) or Shizuku. ${_shizuku.value.message}"
    }

    private suspend fun doStart(): Boolean {
        val c = _config.value
        val kind = chooseBackend(forStart = true)
        _backend.value = kind
        if (kind == null) {
            _error.value = noEngineMessage()
            return false
        }
        val problems = problems(c, kind)
        if (problems.isNotEmpty()) {
            _error.value = problems.joinToString("\n")
            return false
        }
        _error.value = null
        // Start the foreground service now, while the user is still in the app: starting it from the
        // background after a slow engine start is not allowed on Android 12+.
        ensureService()
        attemptedStore.save(c)
        setOwner(kind)
        // The engines only see the networks that are switched on.
        val r = backendFor(kind).start(c.active())
        if (!r.ok) {
            _error.value = "Hotspot failed to start:\n${r.message}"
            refresh()
            if (_status.value.state != EngineState.RUNNING) stopService()
            return false
        }
        _applied.value = c
        appliedStore.save(c)
        refresh()
        return true
    }

    suspend fun stop() {
        _busy.value = "Stopping..."
        var off = false
        try {
            opLock.withLock {
                val kind = _owner.value ?: _backend.value ?: chooseBackend()
                if (kind == null) {
                    _error.value = "SegAP can't reach the engine running the hotspot. Turn the hotspot off in Quick Settings."
                    return@withLock
                }
                val r = backendFor(kind).stop()
                if (!r.ok) _error.value = "Stop reported a problem:\n${r.message.takeLast(400)}"
                refresh()
                val s = _status.value
                // Only forget it when the engine confirms it's off; otherwise the hotspot may still be on.
                off = s.state == EngineState.STOPPED ||
                    (s.state == EngineState.FAILED && !(s.hostapdAlive || s.dhcpAlive || s.daemonAlive))
                if (off) forgetOwner()
                else if (r.ok && s.state == EngineState.UNKNOWN) _error.value = "Couldn't confirm that the hotspot is off."
            }
        } finally {
            _busy.value = null
        }
        if (off) stopService() else refresh()
        // The networks the USB part protects (and lets reach links) are now the saved ones.
        syncUsb(wait = true)
    }


    suspend fun radioLog(): String = _backend.value?.let { backendFor(it).diagnostics() } ?: ""

    // ---- Tailscale for exit nodes

    /** Download/install of SegAP's Tailscale package; null = idle. */
    data class TailscaleSetup(val message: String, val progress: Float? = null, val failed: Boolean = false)

    private val _tailscaleSetup = MutableStateFlow<TailscaleSetup?>(null)
    val tailscaleSetup: StateFlow<TailscaleSetup?> = _tailscaleSetup.asStateFlow()

    fun installTailscaleAsync() {
        if (_tailscaleSetup.value?.failed == false) return // already in progress
        appScope.launch {
            val v = TailscalePackage.VERSION
            val tgz = File(appContext.cacheDir, "tailscale_${v}_arm64.tgz")
            _tailscaleSetup.value = TailscaleSetup("Downloading Tailscale $v...", 0f)
            val dl = TailscalePackage.download(tgz) { done, total ->
                _tailscaleSetup.value = TailscaleSetup("Downloading Tailscale $v (${done / 1_048_576} of ${total / 1_048_576} MB)...", done.toFloat() / total)
            }
            if (dl.isFailure) {
                _tailscaleSetup.value = TailscaleSetup("Download failed: ${dl.exceptionOrNull()?.message ?: "unknown error"}", failed = true)
                return@launch
            }
            _tailscaleSetup.value = TailscaleSetup("Installing Tailscale $v...")
            val r = engine.tailscaleInstall(tgz, TailscalePackage.SHA256)
            tgz.delete()
            _tailscaleSetup.value = if (r.isSuccess) null
            else TailscaleSetup("Install failed: ${r.exceptionOrNull()?.message ?: "unknown error"}", failed = true)
            refresh()
        }
    }

    fun clearTailscaleSetupError() {
        if (_tailscaleSetup.value?.failed == true) _tailscaleSetup.value = null
    }

    /** Starts the group's instance (and a login if needed); returns its state. */
    suspend fun tailscaleUp(groupId: String, hostname: String): TailscaleInstance = engine.tailscaleUp(groupId, hostname)

    suspend fun tailscaleStatus(groupId: String): TailscaleInstance = engine.tailscaleStatus(groupId)

    /** Stops the group's instance unless the running hotspot uses it (it keeps its login). */
    fun tailscaleReleaseAsync(groupId: String) {
        val inUse = _status.value.state == EngineState.RUNNING && _applied.value?.active()?.group(groupId)?.hasTailscaleInstance == true
        if (!inUse && _root.value == true) appScope.launch { engine.tailscaleDown(groupId) }
    }

    /** Signs the group's instance out of the tailnet and forgets it (network deleted or signed out). */
    /**
     * The management server's key login of [groupId]'s node (ts.authkey); null without root. Root is asked as a start
     * asks it ([rootForRequest]).
     */
    suspend fun tsAuthKey(groupId: String, key: String, hostname: String?): com.oshri.multihotspot.engine.TsKeyLogin.Outcome? {
        if (!rootForRequest()) return null
        val r = engine.tailscaleAuthKey(groupId, key, hostname)
        appScope.launch { refresh(probeRoot = appVisible) }
        return r
    }

    /** ts.logout: [groupId]'s node signed out and forgotten; its node id when it was known. */
    suspend fun tsLogout(groupId: String): String? = engine.tailscaleSignOut(groupId).also { appScope.launch { refresh(probeRoot = appVisible) } }

    /**
     * The phone's factory Wi-Fi MAC (hello's device.mac): read with root once per process, kept in a file so the first
     * hello after a restart has it too. null: not known (yet).
     */
    @Volatile var wifiMac: String? = null
        private set
    private var wifiMacRead = false

    private fun wifiMacFile() = File(appContext.filesDir, "wifi_mac")

    private suspend fun ensureWifiMac() {
        if (wifiMacRead || _root.value != true) return
        wifiMacRead = true
        val m = engine.wifiMac() ?: return
        if (m != wifiMac) {
            wifiMac = m
            runCatching { wifiMacFile().writeText(m + "\n") }
        }
    }

    /** The look for this device's Wi-Fi adapters (root only). */
    data class WifiLook(
        val looking: Boolean = false,
        /** As last read; null = not read (yet). */
        val found: WifiIfaces? = null,
        val failed: Boolean = false,
    )

    private val _wifiLook = MutableStateFlow(WifiLook())
    /** The adapters the hotspot can run on, as of the last [lookForWifiAdapters]. */
    val wifiLook: StateFlow<WifiLook> = _wifiLook.asStateFlow()
    private var wifiLookAgain = false

    /** Reads the adapters again, in the background; asked while a look is under way, another one follows it. */
    fun lookForWifiAdapters() {
        if (_root.value != true) return
        if (_wifiLook.value.looking) {
            wifiLookAgain = true
            return
        }
        _wifiLook.update { it.copy(looking = true) }
        appScope.launch {
            do {
                wifiLookAgain = false
                val found = engine.wifiIfaces()
                _wifiLook.value = WifiLook(looking = wifiLookAgain, found = found, failed = found == null)
            } while (wifiLookAgain)
        }
    }

    fun tailscaleLogoutAsync(groupId: String) {
        if (_root.value != true) return // instances only exist with root (ts-gc cleans up later otherwise)
        appScope.launch { engine.tailscaleLogout(groupId) }
    }

    // ---- USB links: RC32 boards on the phone's USB port (root only, whatever engine the hotspot uses)

    /** Why the USB part is greyed out without root. */
    const val USB_NEEDS_ROOT = "Needs root (Magisk)"

    /**
     * USB links need root (the engine sets up the RC32 interfaces, routes and firewall), and nothing else: not the
     * hotspot's engine, so a rooted phone whose profile uses Shizuku still has them.
     */
    val usbAvailable: StateFlow<Boolean> = _root.map { it == true }.stateIn(appScope, SharingStarted.Eagerly, false)

    private val _usb = MutableStateFlow<UsbStatus?>(null)
    /** The RC32s on USB and the links' state, from the engine's USB part (null = not known: no root, or not asked yet). */
    val usb: StateFlow<UsbStatus?> = _usb.asStateFlow()

    private val _usbSwitching = MutableStateFlow<Map<String, String>>(emptyMap())
    /**
     * Operations on an RC32 that take a while (its USB mode, its subnet, its password: it restarts): what is
     * happening, by link id, or by serial for a board without a link ([enableRc32Usb]). Kept until the link is up
     * again, or for at most 60 s.
     */
    val usbSwitching: StateFlow<Map<String, String>> = _usbSwitching.asStateFlow()

    private val _usbErrors = MutableStateFlow<Map<String, String>>(emptyMap())
    /** Why the last such operation failed, by the same keys; also for operations started in the background. */
    val usbErrors: StateFlow<Map<String, String>> = _usbErrors.asStateFlow()

    fun clearUsbError(key: String) = _usbErrors.update { it - key }

    /** What a board's serial console said when SegAP asked it (once per plug-in, while the app is open). */
    data class UsbProbe(
        val serial: String,
        /** USB product id of the board when it was asked: "4071" (USB networking on) or "1001" (off, or maintenance). */
        val pid: String,
        /** Its status; null = no HaLowRouter answer (another ESP32 board, or no answer at all). */
        val status: Rc32Status?,
        /** Attempts so far: a board that didn't answer is asked once more. */
        val tries: Int = 1,
    ) {
        val isRc32: Boolean get() = status != null
        /** Booted for flashing, or in safe mode: USB networking is paused, nothing to turn on. */
        val safeMode: Boolean get() = status?.paused == true
    }

    private val _usbProbes = MutableStateFlow<Map<String, UsbProbe>>(emptyMap())
    /** By serial: RC32s without a link and boards with USB networking off, as their consoles describe them. */
    val usbProbes: StateFlow<Map<String, UsbProbe>> = _usbProbes.asStateFlow()

    /** An RC32 (or a board with USB networking off) was plugged in and Android opened SegAP for it. */
    data class UsbAttach(
        /** 12 uppercase hex; null when Android didn't give it. */
        val serial: String?,
        val productId: Int,
    )

    private val _usbAttached = MutableSharedFlow<UsbAttach>(extraBufferCapacity = 4)
    /** One event per USB_DEVICE_ATTACHED intent (see [onUsbAttachedIntent]). */
    val usbAttached: SharedFlow<UsbAttach> = _usbAttached.asSharedFlow()

    /**
     * The activity got an intent (onCreate / onNewIntent): if it is "an RC32 was plugged in", tell the screens
     * ([usbAttached]) and look for it at once rather than at the next poll.
     */
    fun onUsbAttachedIntent(intent: Intent?) {
        if (intent?.action != UsbManager.ACTION_USB_DEVICE_ATTACHED) return
        val dev = IntentCompat.getParcelableExtra(intent, UsbManager.EXTRA_DEVICE, android.hardware.usb.UsbDevice::class.java)
        if (dev != null && dev.vendorId != RC32_VENDOR && !isLinuxBoard(dev)) return
        // Reading the serial needs the USB permission Android grants with the attach intent; without it, unknown.
        val serial = runCatching { dev?.serialNumber }.getOrNull()?.let { UsbLink.normalizeSerial(it) }
        _usbAttached.tryEmit(UsbAttach(serial, dev?.productId ?: 0))
        appScope.launch { refresh() }
    }

    private const val RC32_VENDOR = 0x303A

    /** An Espressif USB device (an RC32 in any USB mode) or a SegAP board is plugged in, as Android's USB host sees it. */
    private fun rc32Attached(): Boolean = runCatching {
        (appContext.getSystemService(Context.USB_SERVICE) as? UsbManager)?.deviceList?.values?.any { it.vendorId == RC32_VENDOR || isLinuxBoard(it) } == true
    }.getOrDefault(false)

    private fun isLinuxBoard(d: android.hardware.usb.UsbDevice): Boolean = LinuxBoard.isBoard(d.vendorId, d.productId, d.manufacturerName, d.productName)

    /** Started activities of this app ([MultiHotspotApp] counts them): RC32s are polled only while someone looks. */
    @Volatile private var visibleActivities = 0

    fun onActivityVisible(visible: Boolean) {
        visibleActivities = (visibleActivities + if (visible) 1 else -1).coerceAtLeast(0)
    }

    /** An activity of SegAP is on screen (started). */
    val appVisible: Boolean get() = visibleActivities > 0

    /** The hotspot's internet source as the user knows it ("RC32 <link name>" instead of the RC32's routing table). */
    fun upstreamName(upstream: String): String = UsbOps.upstreamName(upstream, _usb.value, _config.value, LinuxBoards::isLinux)

    private suspend fun refreshUsb() {
        // A profile on Shizuku never runs su for the hotspot; links need root, so it is asked once (per process, on
        // screen or off: [rootCheck]) if there are any, switched on or not, or once an RC32 is plugged in (Android
        // lists USB devices without root): else a rooted phone on Shizuku could never add its first link, and an
        // enrolled phone off screen could never apply a link the server switches on or changes.
        if (_root.value == null && (_config.value.usbLinks.isNotEmpty() || rc32Attached())) {
            rootCheck.ask(_root.value, busy = _busy.value != null)
        }
        if (_root.value != true) {
            _usb.value = null
            Rc32Manager.onUsbStatus(null, _config.value, observed = false)
            return
        }
        val u = engine.usbStatus() ?: return // the root call failed: keep what was known
        LinuxBoards.onUsbStatus(u, _config.value)
        // A board SegAP turned USB networking on for is added before the screens see it (never "New RC32 · Add").
        addPendingLinks(u)
        _usb.value = u
        trackUsbOps(u)
        syncUsb(wait = false)
        syncAcl(wait = false)
        // The management agent observes too: its telemetry carries the boards' readings (it refreshes once per report).
        val observed = appVisible || HotspotService.running || MgmtAgent.active
        Rc32Manager.onUsbStatus(u, _config.value, observed)
        if (observed) askLinuxBoards(u)
        if (appVisible) probeBoards(u)
    }

    /**
     * At boot (or after an update), without waiting for the app to be opened: the engine's status turns Wi-Fi back on
     * if the device went down while the hotspot had its only Wi-Fi interface, and the USB links come up.
     */
    suspend fun onBoot() {
        if (prefs.tookOnlyWifi && rootCheck.ask(_root.value, busy = _busy.value != null) == true) rememberOnlyWifi(engine.status())
        if (_config.value.usbLinks.none { it.enabled }) return // no su (and no Magisk toast) for phones without links
        // The process's one check off screen (the management agent's first report may be asking it already).
        if (rootCheck.ask(_root.value, busy = _busy.value != null) != true) return
        refreshUsb()
    }

    // The USB part's config as the engine last accepted it in this process (usbAppliedKnown false = not yet).
    private val usbLock = Mutex()
    private var usbApplied: String? = null
    private var usbAppliedKnown = false
    private var usbTriedText: String? = null
    private var usbTriedAt = 0L

    /** What the engine's USB part should run now (see [UsbOps.usbConfFor]). */
    private fun usbConfText(): String? =
        UsbOps.usbConfFor(_config.value, _applied.value, _status.value.state == EngineState.RUNNING, Process.myUid())

    /**
     * Starts the USB part the first time in this process that root is there and a link is switched on, and again
     * whenever its loop isn't running while it should.
     */
    suspend fun ensureUsbStarted() = syncUsb(wait = true)

    /**
     * Makes the engine's USB part run [usbConfText]: (re)starts it when the text changed since the engine last took
     * it, when this process hasn't told it yet, or when the status says its loop isn't running; stops it when no
     * link is switched on any more. The hotspot never restarts for this. [wait]: queue behind a change in progress
     * (a save must reach the engine); status polls skip instead. A failing start is retried every 30 s at most: each
     * try holds the root shell for up to 20 s.
     */
    private suspend fun syncUsb(wait: Boolean) {
        if (_root.value != true) return
        if (wait) usbLock.lock() else if (!usbLock.tryLock()) return
        try {
            val text = usbConfText()
            val u = _usb.value
            val needStop = text == null && ((usbAppliedKnown && usbApplied != null) || u?.running == true)
            val needStart = text != null && (!usbAppliedKnown || text != usbApplied || u?.running == false)
            if (!needStop && !needStart) {
                // Nothing configured and nothing running: nothing to do until a link is added.
                if (text == null && u != null) { usbApplied = null; usbAppliedKnown = true }
                return
            }
            val now = SystemClock.elapsedRealtime()
            if (text == usbTriedText && usbTriedAt != 0L && now - usbTriedAt < 30_000) return
            usbTriedText = text
            usbTriedAt = now
            val r = engine.usbStart(text)
            if (r.ok) {
                usbApplied = text
                usbAppliedKnown = true
                usbTriedAt = 0L
                _usb.value = _usb.value?.copy(running = text != null)
            }
        } finally {
            usbLock.unlock()
        }
    }

    // ---- The access policy (the management server's; root engine only, applied live: mh_engine.sh "acl")

    // The acl.conf the engine last accepted in this process (aclAppliedKnown false = not yet).
    private val aclLock = Mutex()
    private var aclApplied: String? = null
    private var aclAppliedKnown = false
    private var aclTriedText: String? = null
    private var aclTriedAt = 0L

    /** The share as the engine should run it now: resolved against the networks on the air ([AclConf.target]). */
    private fun aclConfText(): String? = ConfigWriter.aclConf(
        AclConf.target(_config.value, _applied.value, _status.value.state == EngineState.RUNNING)
    )

    /** The management server saved a new share: applied now, in the background (see [syncAcl]). */
    fun applyAclAsync() {
        appScope.launch { syncAcl(wait = true) }
    }

    /**
     * Makes the engine run [aclConfText] when it changed since the engine last took it (or this process hasn't told
     * it yet). Root only, and never while the hotspot starts or stops (a start writes the share itself and syncs
     * again when it is done). [wait]: queue behind a change in progress; status polls skip instead. A failing apply
     * is retried every 30 s at most.
     */
    private suspend fun syncAcl(wait: Boolean) {
        if (_root.value != true || _busy.value != null) return
        if (wait) aclLock.lock() else if (!aclLock.tryLock()) return
        try {
            val text = aclConfText()
            if (aclAppliedKnown && text == aclApplied) return
            val now = SystemClock.elapsedRealtime()
            if (!wait && text == aclTriedText && aclTriedAt != 0L && now - aclTriedAt < 30_000) return
            aclTriedText = text
            aclTriedAt = now
            val r = engine.aclApply(text)
            if (r.ok && r.output.contains("OK")) {
                aclApplied = text
                aclAppliedKnown = true
                aclTriedAt = 0L
            }
        } finally {
            aclLock.unlock()
        }
    }

    /** Switches a USB link on or off: applies at once (the hotspot doesn't restart). Returns why it can't, or null. */
    fun setUsbLinkEnabled(id: String, on: Boolean): String? {
        val c = _config.value
        val l = c.usbLink(id) ?: return "That USB link no longer exists"
        if (l.enabled == on) return null
        val candidate = c.copy(usbLinks = c.usbLinks.map { if (it.id == id) it.copy(enabled = on) else it })
        if (on) UsbOps.linkErrors(candidate, l).takeIf { it.isNotEmpty() }?.let { return it.joinToString("\n") }
        updateConfig(candidate)
        return null
    }

    /**
     * A new link for the RC32 with [serial] ("RC32 is the router" by default, the phone's addressing pre-filled for
     * a later switch). [name]: else the board's own name when known, or "RC32 " + the end of its serial. A board that
     * runs SegAP itself is also told the link's direction, in the background, unless its USB port is set so already.
     * @return its id, or why not.
     */
    fun addUsbLink(serial: String, name: String? = null, mode: UsbLinkMode = UsbLinkMode.RC32_ROUTER): Result<String> {
        val s = UsbLink.normalizeSerial(serial) ?: return Result.failure(IllegalArgumentException("'$serial' is not an RC32 serial number"))
        val c = _config.value
        c.usbLinks.firstOrNull { it.serial == s }?.let { return Result.failure(IllegalArgumentException("This RC32 already has a USB link (${it.name})")) }
        if (c.usbLinks.size >= Validation.MAX_USB_LINKS) return Result.failure(IllegalArgumentException("At most ${Validation.MAX_USB_LINKS} USB links"))
        val link = c.suggestUsbLink(s, name?.trim()?.takeIf { it.isNotEmpty() } ?: defaultLinkName(s), mode)
        val candidate = c.copy(usbLinks = c.usbLinks + link)
        UsbOps.linkErrors(candidate, link).takeIf { it.isNotEmpty() }?.let { return Result.failure(IllegalArgumentException(it.joinToString("\n"))) }
        // It has a network interface in every role (Off: only for managing it), so the link alone says nothing.
        val tell = linuxNeedsRole(link)
        if (tell) linuxStatus(s)?.let { LinuxBoard.refusal(it) }?.let { return Result.failure(IllegalArgumentException(it)) }
        updateConfig(candidate)
        if (tell) appScope.launch { setUpRc32(link.id) }
        return Result.success(link.id)
    }

    private fun defaultLinkName(serial: String): String =
        (_usbProbes.value[serial]?.status ?: LinuxBoards.states.value[serial]?.status)?.hostname?.takeIf { it.isNotBlank() }
            ?: "${if (LinuxBoards.isLinux(serial)) "Board" else "RC32"} ${serial.takeLast(4)}"

    /** Deletes a link; no network or link keeps access to it. The board's saved login is kept (for plugging it in again). */
    fun deleteUsbLink(id: String): String? {
        val c = _config.value
        if (c.usbLink(id) == null) return "That USB link no longer exists"
        updateConfig(UsbOps.withoutLink(c, id))
        return null
    }

    /**
     * Deletes Wi-Fi network [id] (GroupEditScreen): its fixed IPs go, and so does access to it from other networks
     * and from USB links. Like any network change, the hotspot drops it at the next Apply.
     */
    fun deleteGroup(id: String) = updateConfig(UsbOps.withoutGroup(_config.value, id))

    /**
     * Saves [candidate], the config with link [linkId] edited (and maybe the networks' access to it): applies at
     * once. A link whose RC32 is the router's uplink and whose addressing changed while the board is plugged in gets
     * that addressing written into the RC32 as well ("Set up the RC32", in the background: see [usbSwitching],
     * [usbErrors]). @return the problems that stop it from being saved (empty = saved).
     */
    fun saveUsbLink(candidate: HotspotConfig, linkId: String): List<String> {
        val link = candidate.usbLink(linkId) ?: return listOf("That USB link no longer exists")
        val errors = UsbOps.linkErrors(candidate, link)
        if (errors.isNotEmpty()) return errors
        val old = _config.value.usbLink(linkId)
        updateConfig(candidate)
        val plugged = _usb.value?.device(link.serial) != null
        if (plugged && link.enabled && link.isPhoneRouter && old?.isPhoneRouter == true && UsbOps.addressingChanged(old, link)) {
            appScope.launch { setUpRc32(linkId, was = old) }
        }
        return emptyList()
    }

    /**
     * Changes which side of link [id] is the router: the RC32 is told first over its USB console (it restarts in
     * the new USB mode), then the link is saved with [mode] and applied. On an error nothing changes.
     * @return null, or why it didn't work.
     */
    suspend fun setUsbLinkDirection(id: String, mode: UsbLinkMode): String? {
        val c = _config.value
        val link = c.usbLink(id) ?: return "That USB link no longer exists"
        if (link.mode == mode) return null
        // A managed HaLow network ends when the RC32 becomes the router: its HaLow LAN gets its NAT back.
        val restoreNat = link.managedHalow && mode == UsbLinkMode.RC32_ROUTER
        val target = link.copy(mode = mode, managedHalow = link.managedHalow && !restoreNat)
        val candidate = c.copy(usbLinks = c.usbLinks.map { if (it.id == id) target else it })
        UsbOps.linkErrors(candidate, target).takeIf { it.isNotEmpty() }?.let { return it.joinToString("\n") }
        if (LinuxBoards.isLinux(link.serial)) return linuxRole(link, target)
        val what = if (mode == UsbLinkMode.PHONE_ROUTER) "Switching the RC32 to uplink mode... (about 15 s)"
            else "Switching the RC32 to LAN mode... (about 15 s)"
        return rc32Op(id, what) {
            pushMode(target, null, halowNat = if (restoreNat) true else null) ?: run {
                val now = _config.value
                updateConfig(now.copy(usbLinks = now.usbLinks.map { if (it.id == id) it.copy(mode = mode, managedHalow = target.managedHalow) else it }))
                null
            }
        }
    }

    /**
     * Writes link [id]'s USB mode into its RC32 again, without changing the link: for an RC32 that isn't in the mode
     * the link expects ("Set up the RC32": its uplink mode with the link's static address; "Switch the RC32 to LAN
     * mode"), and after a phone-is-the-router link's addressing changed ([was]: the link before that). @return null, or
     * why it didn't work.
     */
    suspend fun setUpRc32(id: String, was: UsbLink? = null): String? {
        val link = _config.value.usbLink(id) ?: return "That USB link no longer exists"
        if (LinuxBoards.isLinux(link.serial)) return linuxRole(was ?: link, link)
        val what = if (link.isPhoneRouter) "Setting up the RC32... (about 15 s)" else "Switching the RC32 to LAN mode... (about 15 s)"
        return rc32Op(id, what) { pushMode(link, null) }
    }

    /**
     * A board plugged in with USB networking off (USB id 1001): turns it on in [mode]'s USB mode over its console,
     * and adds a link for it once it is back with USB networking. @return null, or why not.
     */
    suspend fun enableRc32Usb(serial: String, mode: UsbLinkMode = UsbLinkMode.RC32_ROUTER): String? {
        val s = UsbLink.normalizeSerial(serial) ?: return "'$serial' is not an RC32 serial number"
        val key = _config.value.usbLinks.firstOrNull { it.serial == s }?.id ?: s
        return rc32Op(key, "Turning on the RC32's USB networking... (about 15 s)") {
            val st = readStatus(s).getOrElse { return@rc32Op it.message }
            val c = _config.value
            // A board that has a link already (its USB networking was turned off since) gets that link's mode.
            val link = c.usbLinks.firstOrNull { it.serial == s }
                ?: c.suggestUsbLink(s, st.hostname.takeIf { it.isNotBlank() } ?: defaultLinkName(s), mode)
            pushMode(link, st) ?: run {
                if (c.usbLinks.none { it.serial == s }) pendingLinks[s] = link to SystemClock.elapsedRealtime()
                null
            }
        }
    }

    /**
     * An RC32 that is the router picked a subnet the phone already uses (reason subnet_conflict): moves its USB LAN to
     * a free 192.168.K.0/24 (K in 170-249, as the board itself would pick). @return null, or why not.
     */
    suspend fun moveRc32Subnet(id: String): String? {
        val link = _config.value.usbLink(id) ?: return "That USB link no longer exists"
        if (link.isPhoneRouter) return "Only an RC32 that is the router has its own subnet"
        if (LinuxBoards.isLinux(link.serial)) return linuxMove(link)
        val now = _usb.value?.link(id)
        val current = now?.ip?.let { Ipv4.parse(it) }?.let { it to (now.prefix ?: 24) }
        return rc32Op(id, "Moving the RC32 to another subnet... (about 15 s)") {
            val k = UsbOps.freeRc32Octet(_config.value, _usb.value, engine.liveSubnets(), current)
                ?: return@rc32Op "No free subnet in 192.168.170-249.x"
            _usbSwitching.update { it + (id to "Moving the RC32 to 192.168.$k.0/24... (about 15 s)") }
            consoleSet(link.serial, UsbOps.moveSubnetCommand(k))
        }
    }

    /**
     * Sets the RC32's admin password over its USB console (no login needed there: for when SegAP's saved one is
     * wrong), then saves it as SegAP's. @return null, or why not.
     */
    suspend fun resetRc32Password(serial: String, newPass: String): String? {
        UsbOps.adminPassProblem(newPass)?.let { return it }
        val s = UsbLink.normalizeSerial(serial) ?: return "'$serial' is not an RC32 serial number"
        if (LinuxBoards.isLinux(s)) return "This board runs SegAP itself: its password is changed on the board's own page"
        val key = _config.value.usbLinks.firstOrNull { it.serial == s }?.id ?: s
        return rc32Op(key, "Setting the RC32's password... (it restarts, about 15 s)") {
            consoleSet(s, UsbOps.passwordCommand(newPass)) ?: run {
                Rc32Manager.logins.set(s, Rc32Manager.logins.get(s).user, newPass)
                null
            }
        }
    }

    /** The RC32's status read over its USB console (works in every USB mode, without its login). */
    suspend fun readRc32Status(serial: String): Result<Rc32Status> {
        if (_root.value != true) return Result.failure(IllegalStateException(USB_NEEDS_ROOT))
        return appScope.async { consoleLock.withLock { readStatus(serial) } }.await()
    }

    /** One console conversation at a time: each takes seconds, and a second reader would steal the first's answer. */
    private val consoleLock = Mutex()

    /** Links to add once their board is back with USB networking ([enableRc32Usb]), by serial, with when. */
    private val pendingLinks = mutableMapOf<String, Pair<UsbLink, Long>>()

    /**
     * Operations in [usbSwitching] the board confirmed: when, and whether their link was seen down since (the RC32
     * restarted). Ones still talking to the board aren't here: they end by themselves.
     */
    private val usbOps = mutableMapOf<String, Pair<Long, Boolean>>()

    /**
     * Runs a console operation [block] on the board of [key] (a link id, or a serial): one per board at a time, shown in
     * [usbSwitching] meanwhile; its error goes to [usbErrors]. In the app's scope: a board told to switch must not
     * be left half done because the screen that asked was closed.
     */
    private suspend fun rc32Op(key: String, message: String, block: suspend () -> String?): String? {
        if (_root.value != true) return USB_NEEDS_ROOT
        _usbSwitching.value[key]?.let { busy ->
            val board = if (LinuxBoards.isLinux(_config.value.usbLink(key)?.serial ?: key)) "board" else "RC32"
            return "Wait until the $board has finished: ${busy.substringBefore("...").replaceFirstChar { it.lowercase() }}"
        }
        _usbSwitching.update { it + (key to message) }
        _usbErrors.update { it - key }
        return appScope.async {
            val err = try {
                consoleLock.withLock { block() }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                e.message ?: "Something went wrong talking to the RC32"
            }
            if (err != null) {
                _usbSwitching.update { it - key }
                _usbErrors.update { it + (key to err) }
            } else {
                // Shown until the board is back (trackUsbOps); it restarts about 1.5 s after confirming.
                if (stayed.remove(key)) _usbSwitching.update { it - key }
                else usbOps[key] = SystemClock.elapsedRealtime() to false
                syncUsb(wait = true)
            }
            err
        }.await()
    }

    /** Clears finished operations: the link is up with an address again (after the RC32 restarted), or 60 s passed. */
    private fun trackUsbOps(u: UsbStatus) {
        if (usbOps.isEmpty()) return
        val now = SystemClock.elapsedRealtime()
        val done = mutableListOf<String>()
        for ((key, op) in usbOps.toList()) {
            val (since, seenDown) = op
            val link = u.link(key)
            val serialKey = _config.value.usbLink(key) == null
            val down = if (serialKey) u.device(key)?.networking != true else link?.up != true
            if (down && !seenDown) usbOps[key] = since to true
            // A phone-is-the-router link is "up" once the phone's side is: the board must have answered too.
            val ready = if (serialKey) u.device(key)?.networking == true
                else link?.up == true && link.peer != null && link.reason?.startsWith("no_peer") != true
            // Ready again after a restart; or ready all along (a change the board applied without one) after 20 s. A
            // board that runs SegAP has 90 s to come up in its new role, then it goes back (followLinuxChange).
            val changing = linuxChanges.containsKey(key)
            if (now - since > (if (changing) LINUX_CHANGE_MS else 60_000) || (ready && (seenDown || now - since > 20_000)) ||
                (changing && seenDown && link?.state == "error")) done += key
            else if (changing && now - since > 30_000) _usbSwitching.update { it + (key to LINUX_WAITING) }
        }
        if (done.isEmpty()) return
        done.forEach { usbOps.remove(it) }
        _usbSwitching.update { it - done.toSet() }
    }

    /** Adds the links [enableRc32Usb] promised once their board shows up with USB networking (within 2 min). */
    private fun addPendingLinks(u: UsbStatus) {
        if (pendingLinks.isEmpty()) return
        val now = SystemClock.elapsedRealtime()
        for ((serial, p) in pendingLinks.toList()) {
            val (link, since) = p
            if (now - since > 120_000) { pendingLinks.remove(serial); continue }
            if (u.device(serial)?.networking != true) continue
            pendingLinks.remove(serial)
            val c = _config.value
            if (c.usbLinks.any { it.serial == serial } || c.usbLinks.size >= Validation.MAX_USB_LINKS) continue
            val l = if (c.usbLink(link.id) != null || c.group(link.id) != null) link.copy(id = c.nextUsbLinkId()) else link
            val candidate = c.copy(usbLinks = c.usbLinks + l)
            if (UsbOps.linkErrors(candidate, l).isEmpty()) updateConfig(candidate)
        }
    }

    /**
     * Asks each new board without a link (and each with USB networking off) for its status over its console, once
     * per plug-in (once more if it didn't answer): the Networks tab names it and offers what fits. Off the main
     * thread's way: in the app's scope, one at a time.
     */
    private fun probeBoards(u: UsbStatus) {
        val present = u.devices.associateBy { it.serial }
        // Unplugged (or now another kind of device): ask again next time.
        _usbProbes.update { m -> m.filter { (s, p) -> present[s]?.pid == p.pid } }
        val linked = _config.value.usbLinks.map { it.serial }.toSet()
        val wanted = u.devices.filter { d -> !d.linux && (!d.networking || d.serial !in linked) }.filter { d ->
            val p = _usbProbes.value[d.serial]
            d.serial !in probing && (p == null || (p.status == null && p.tries < 2))
        }
        wanted.forEach { d ->
            probing += d.serial
            appScope.launch {
                try {
                    probe(d)
                } finally {
                    probing -= d.serial
                }
            }
        }
    }

    private val probing = mutableSetOf<String>()

    private suspend fun probe(d: UsbDevice) {
        val st = consoleLock.withLock { readStatus(d.serial) }.getOrNull()
        val tries = (_usbProbes.value[d.serial]?.tries ?: 0) + 1
        _usbProbes.update { it + (d.serial to UsbProbe(d.serial, d.pid, st, tries)) }
    }

    /** The board's status over its console; fails with the reason in the app's words. Hold [consoleLock]. */
    private suspend fun readStatus(serial: String): Result<Rc32Status> {
        val r = engine.usbConsole(serial, "status")
        r.failure?.let { return Result.failure(IllegalStateException(it)) }
        val st = r.json?.let { Rc32Status.parse(it) }
            ?: return Result.failure(IllegalStateException("The board on USB didn't answer like an RC32 with HaLowRouter"))
        return Result.success(st)
    }

    // ---- Boards that run SegAP themselves (LinuxBoard)

    /** Changes of role their boards confirmed, by link id, until the link is up in the new one or the board went back. */
    private val linuxChanges = mutableMapOf<String, LinuxBoard.RoleChange>()

    /** Operations ([rc32Op]) after which the board stays on the cable: nothing to wait for. */
    private val stayed = mutableSetOf<String>()

    /** The board's own 90 s, and the time to reconnect before and after. */
    private const val LINUX_CHANGE_MS = LinuxBoard.BACK_AFTER_MS + 30_000
    private const val LINUX_WAITING = "Waiting for the board... (it goes back by itself after 90 seconds)"

    /** What the board [serial] said last, if it did since it was plugged in. */
    private fun linuxStatus(serial: String): Rc32Status? = LinuxBoards.states.value[serial]?.now(_usb.value?.device(serial))

    /** The new link [link] is to a board that must be told its role. */
    private fun linuxNeedsRole(link: UsbLink): Boolean = LinuxBoards.isLinux(link.serial) && LinuxBoard.needsRole(linuxStatus(link.serial), link)

    /** Asks the boards that are due one for their status, one at a time, in the app's scope. */
    private fun askLinuxBoards(u: UsbStatus) {
        val c = _config.value
        val now = SystemClock.elapsedRealtime()
        // One that is unplugged or was given up on is forgotten after a while.
        linuxChanges.entries.removeAll { (id, ch) -> c.usbLink(id) == null || now - ch.at > LINUX_CHANGE_MS + 30_000 }
        val changing = linuxChanges.keys.mapNotNull { c.usbLink(it)?.serial }.toSet()
        LinuxBoards.due(u, now, changing, visible = appVisible).forEach { d ->
            appScope.launch {
                val st = consoleLock.withLock { LinuxBoard.status(engine.usbConsole(d.serial, "status")) }
                LinuxBoards.heard(d, st, System.currentTimeMillis())
                st.onSuccess { followLinuxChange(d, it) }
            }
        }
    }

    /** A board said [st] while its role is being changed: does it keep the new one, or did it go back? Then so does its link. */
    private fun followLinuxChange(d: UsbDevice, st: Rc32Status) {
        val c = _config.value
        val link = c.usbLinks.firstOrNull { it.serial == d.serial } ?: return
        val change = linuxChanges[link.id] ?: return
        when (LinuxBoard.outcome(change, st, SystemClock.elapsedRealtime(), LinuxBoard.linkReady(_usb.value?.link(link.id)))) {
            LinuxBoard.Outcome.WAITING -> return
            LinuxBoard.Outcome.KEPT -> linuxChanges.remove(link.id)
            LinuxBoard.Outcome.WENT_BACK -> {
                linuxChanges.remove(link.id)
                usbOps.remove(link.id)
                _usbSwitching.update { it - link.id }
                _usbErrors.update { it + (link.id to LinuxBoard.returnText(st, change)) }
                val back = LinuxBoard.afterReturn(link, change, st)
                val candidate = c.copy(usbLinks = c.usbLinks.map { if (it.id == link.id) back else it })
                // (A network made meanwhile may be in the way: then the card says what doesn't fit.)
                if (back != link && UsbOps.linkErrors(candidate, back).isEmpty()) updateConfig(candidate)
            }
        }
    }

    /** What changed on a board's port with [ch], for [link] as it was ([was]) and is now; null, or why nothing did. */
    private fun linuxChanged(was: UsbLink, link: UsbLink, ch: LinuxBoard.Change): String? {
        ch.error?.let { return it }
        ch.warning?.let { w -> _usbErrors.update { it + (link.id to "The board saved it, but: $w") } }
        if (ch.reconnects) linuxChanges[link.id] = LinuxBoard.RoleChange(was, link, SystemClock.elapsedRealtime(), ch.lanIp)
        else stayed += link.id
        LinuxBoards.refresh(link.serial)
        return null
    }

    /**
     * Without a link that comes up the board would go back by itself: the link must be on. (USB links don't depend on the
     * hotspot, so that may be off.)
     */
    private fun linuxNoLink(link: UsbLink): String? =
        if (link.enabled) null else "The link is switched off: switch it on first. The board goes back by itself when the link doesn't come up."

    /** Puts the board of [link] (which was [was]) into [link]'s role, then saves the link's direction. @return null, or why not. */
    private suspend fun linuxRole(was: UsbLink, link: UsbLink): String? {
        linuxNoLink(link)?.let { return it }
        return rc32Op(link.id, "Switching the board to ${LinuxBoard.roleWord(LinuxBoard.roleFor(link))}... (it reconnects, a few seconds)") {
            val live = if (link.isPhoneRouter) emptyList() else engine.liveSubnets(except = _usb.value?.device(link.serial)?.iface)
            val taken = LinuxBoard.takenNets(_config.value, _usb.value, live, link.id)
            val ch = LinuxBoard.setRole(link, { engine.usbConsole(link.serial, it) }, taken) { own -> UsbOps.freeRc32Octet(_config.value, _usb.value, live, own) }
            linuxChanged(was, link, ch) ?: run {
                val now = _config.value
                if (now.usbLink(link.id)?.mode != link.mode) {
                    updateConfig(now.copy(usbLinks = now.usbLinks.map { if (it.id == link.id) it.copy(mode = link.mode, managedHalow = false) else it }))
                }
                null
            }
        }
    }

    /** Moves the LAN of [link]'s board to a free subnet. */
    private suspend fun linuxMove(link: UsbLink): String? {
        linuxNoLink(link)?.let { return it }
        return rc32Op(link.id, "Moving the board to another subnet... (it reconnects, a few seconds)") {
            val now = _usb.value?.link(link.id)
            val current = now?.ip?.let { Ipv4.parse(it) }?.let { it to (now.prefix ?: 24) }
            val k = UsbOps.freeRc32Octet(_config.value, _usb.value, engine.liveSubnets(), current) ?: return@rc32Op LinuxBoard.NO_FREE_SUBNET
            _usbSwitching.update { it + (link.id to "Moving the board to 192.168.$k.0/24... (it reconnects, a few seconds)") }
            linuxChanged(link, link, LinuxBoard.moveSubnet(k) { engine.usbConsole(link.serial, it) })
        }
    }

    /**
     * Tells the RC32 of [link] to use [link]'s mode (and, for its uplink mode, the link's addressing; a managed HaLow
     * network's NAT off again). [known]: its status if just read. [halowNat]: NAT on its HaLow LAN to set instead.
     * Hold [consoleLock]. @return null, or why not.
     */
    private suspend fun pushMode(link: UsbLink, known: Rc32Status?, halowNat: Boolean? = null): String? {
        val st = known ?: readStatus(link.serial).getOrElse { return it.message }
        if (st.paused) return "The RC32 is in flashing/safe mode - unplug it and plug it in again, then try again"
        var sendWanAdmin = false
        if (link.isPhoneRouter) {
            if (!st.supportsUplinkMode) return "This RC32's firmware has no USB uplink mode - update it first"
            // Admin from the phone over the uplink: on unless the board already has a setting (the user's choice).
            val cfg = engine.usbConsole(link.serial, "config").json
            sendWanAdmin = cfg?.optJSONObject("usb")?.has("wan_admin") != true
        }
        val nat = halowNat ?: if (link.isPhoneRouter && link.managedHalow) false else null
        return consoleSet(link.serial, UsbOps.modeCommand(link, link.mode, sendWanAdmin, nat))
    }

    /**
     * What turning link [id]'s managed HaLow network on or off ([on]) would take, from its RC32's own config read
     * over its console now: problems that stop it, warnings for the user (UsbOps.managedHalowPlan).
     */
    suspend fun checkManagedHalow(id: String, on: Boolean): Result<UsbOps.ManagedHalowPlan> {
        val link = _config.value.usbLink(id) ?: return Result.failure(IllegalStateException("That USB link no longer exists"))
        if (_root.value != true) return Result.failure(IllegalStateException(USB_NEEDS_ROOT))
        return appScope.async {
            consoleLock.withLock {
                val st = readStatus(link.serial).getOrElse { return@withLock Result.failure(it) }
                if (st.paused) return@withLock Result.failure(IllegalStateException("The RC32 is in flashing/safe mode - unplug it and plug it in again, then try again"))
                val cfg = engine.usbConsole(link.serial, "config").json
                    ?: return@withLock Result.failure(IllegalStateException("The RC32 didn't send its settings over USB"))
                Result.success(UsbOps.managedHalowPlan(link, cfg, on))
            }
        }.await()
    }

    /**
     * Turns link [id]'s managed HaLow network on or off ("Phone is the router" links): NAT on the RC32's HaLow LAN off
     * (or back on) over its console, the RC32 restarts; turned on, that LAN is listed behind the RC32 so the phone
     * routes it (and its devices reach the internet through the phone). Checked again first: nothing changes on a
     * problem. @return null, or why not.
     */
    suspend fun setManagedHalow(id: String, on: Boolean): String? {
        val link = _config.value.usbLink(id) ?: return "That USB link no longer exists"
        if (link.managedHalow == on) return null
        val what = if (on) "Turning off NAT on the RC32's HaLow network... (it restarts, about 15 s)"
            else "Turning NAT back on on the RC32's HaLow network... (it restarts, about 15 s)"
        return rc32Op(id, what) {
            val st = readStatus(link.serial).getOrElse { return@rc32Op it.message }
            if (st.paused) return@rc32Op "The RC32 is in flashing/safe mode - unplug it and plug it in again, then try again"
            val cfg = engine.usbConsole(link.serial, "config").json ?: return@rc32Op "The RC32 didn't send its settings over USB"
            val now = _config.value
            val current = now.usbLink(id) ?: return@rc32Op "That USB link no longer exists"
            val plan = UsbOps.managedHalowPlan(current, cfg, on)
            if (plan.problems.isNotEmpty()) return@rc32Op plan.problems.joinToString("\n")
            val lan = plan.halowLan?.takeIf { on && it !in current.remoteSubnets }
            val target = current.copy(managedHalow = on, remoteSubnets = if (lan != null) current.remoteSubnets + lan else current.remoteSubnets)
            val candidate = now.copy(usbLinks = now.usbLinks.map { if (it.id == id) target else it })
            UsbOps.linkErrors(candidate, target).takeIf { it.isNotEmpty() }?.let { return@rc32Op it.joinToString("\n") }
            consoleSet(link.serial, plan.command) ?: run {
                val latest = _config.value
                updateConfig(latest.copy(usbLinks = latest.usbLinks.map {
                    if (it.id == id) it.copy(managedHalow = on, remoteSubnets = if (lan != null && lan !in it.remoteSubnets) it.remoteSubnets + lan else it.remoteSubnets)
                    else it
                }))
                null
            }
        }
    }

    /**
     * Sends a "config set" [line] to the board with [serial] over its console: null if it confirmed (reported to the
     * management server as rc32.config.changed), else why not. Hold [consoleLock].
     */
    private suspend fun consoleSet(serial: String, line: String): String? {
        val r = engine.usbConsole(serial, line)
        return confirmed(r) ?: run {
            Rc32Events.configChanged(Rc32ConfigChange(serial, Rc32Events.VIA_CONSOLE, Rc32Events.consoleKeys(line), r.result != "OK saved, applied"))
            null
        }
    }

    /**
     * Prepares the board with [serial] for management over its USB console ([Rc32Prepare]: Prepare for management,
     * and the server's usb.pair). It needn't have a link, nor USB networking. [fromServer]: the server's usb.pair,
     * whose answer says what changed (no rc32.config.changed for it). Fails with a [Rc32Prepare.PrepareError].
     */
    suspend fun prepareRc32(serial: String, plan: Rc32Prepare.Plan, fromServer: Boolean = false): Result<Rc32Prepare.Outcome> {
        val s = UsbLink.normalizeSerial(serial) ?: return Result.failure(Rc32Prepare.PrepareError(Rc32Prepare.Kind.INVALID, "'$serial' is not an RC32 serial number"))
        if (_root.value != true) return Result.failure(Rc32Prepare.PrepareError(Rc32Prepare.Kind.UNAVAILABLE, USB_NEEDS_ROOT))
        if (LinuxBoards.isLinux(s)) return Result.failure(Rc32Prepare.PrepareError(Rc32Prepare.Kind.FAILED,
            "The board $s runs SegAP itself: it isn't paired like a HaLow board. Enroll it with the management server on its own page"))
        if (_usb.value?.device(s)?.tty == null) {
            return Result.failure(Rc32Prepare.PrepareError(Rc32Prepare.Kind.UNAVAILABLE, "No RC32 $s with a USB console is plugged into this phone"))
        }
        val key = _config.value.usbLinks.firstOrNull { it.serial == s }?.id ?: s
        _usbSwitching.value[key]?.let { busy ->
            return Result.failure(Rc32Prepare.PrepareError(Rc32Prepare.Kind.BUSY,
                "Wait until the RC32 has finished: ${busy.substringBefore("...").replaceFirstChar { it.lowercase() }}"))
        }
        var outcome: Rc32Prepare.Outcome? = null
        var failure: Rc32Prepare.PrepareError? = null
        val err = rc32Op(key, "Preparing the RC32 for management... (it restarts, about 15 s)") {
            try {
                outcome = Rc32Prepare.run(s, plan, { line -> engine.usbConsole(s, line) }, Rc32Manager.logins) { change ->
                    if (!fromServer) Rc32Events.configChanged(change)
                }
                null
            } catch (e: Rc32Prepare.PrepareError) {
                failure = e
                e.message
            }
        }
        outcome?.let { return Result.success(it) }
        return Result.failure(failure ?: Rc32Prepare.PrepareError(Rc32Prepare.Kind.FAILED, err ?: "Something went wrong talking to the RC32"))
    }

    /** null if the board confirmed a "config set" ("OK saved, rebooting" / "OK saved, applied"), else why not. */
    private fun confirmed(r: ConsoleReply): String? = when {
        r.ok -> null
        r.error != null -> "The RC32 refused: ${r.error}"
        r.failure != null -> r.failure
        else -> "The RC32 didn't confirm the change (no answer on its USB console)"
    }

    private fun appliedFile() = File(appContext.filesDir, "applied.json")
    private fun attemptedFile() = File(appContext.filesDir, "attempted.json")

    private fun ensureService() {
        if (HotspotService.running) return
        try {
            ContextCompat.startForegroundService(appContext, Intent(appContext, HotspotService::class.java))
        } catch (e: IllegalStateException) {
            // App is in the background: not allowed now. The next refresh from the UI starts it.
        }
    }

    private fun stopService() {
        appContext.stopService(Intent(appContext, HotspotService::class.java))
    }
}
