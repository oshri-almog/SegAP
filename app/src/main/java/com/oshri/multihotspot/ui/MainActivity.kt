package com.oshri.multihotspot.ui

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.Lan
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.WifiTethering
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.TextUnit
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.mgmt.MgmtAgent
import com.oshri.multihotspot.rc32.LinuxBoards
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    /**
     * The intent that started the activity still has to go to the controller (an RC32 plugged in). Only once the
     * screen listens for it ([AppRoot]'s onListening): the event isn't kept for later. Not again when the activity is
     * recreated: the same intent would count as a second plug-in.
     */
    private var startIntentPending = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        HotspotController.init(this)
        startIntentPending = savedInstanceState == null
        // Management server: an enrollment link (or its notification) opens its screen (the agent starts in onStart).
        if (savedInstanceState == null) MgmtAgent.onIntent(intent)
        enableEdgeToEdge()
        // Draw beside the camera hole too (otherwise the system blacks out that strip); AppRoot pads content clear of it.
        window.attributes = window.attributes.apply {
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
        }
        hideSystemBars()
        setContent {
            MultiHotspotTheme {
                AppRoot(onListening = {
                    if (startIntentPending) {
                        startIntentPending = false
                        HotspotController.onUsbAttachedIntent(intent)
                    }
                })
            }
        }
    }

    /**
     * Each time SegAP comes on screen (the activity may have stayed alive in the background): an enrolled phone's
     * management agent starts if it isn't running (Android refused it in the background after enrolling, or its
     * service died), and takes the location permission granted in Android's settings meanwhile.
     */
    override fun onStart() {
        super.onStart()
        MgmtAgent.startIfEnabled(this)
    }

    /** singleTop: Android brings the running activity back for an RC32 that was plugged in. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        HotspotController.onUsbAttachedIntent(intent)
        MgmtAgent.onIntent(intent)
    }

    // Dialogs, the keyboard or a swipe can bring the bars back; hide them again when we regain focus.
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    /** Full screen: status and navigation bars hidden; a swipe from the edge shows them briefly. */
    private fun hideSystemBars() {
        WindowCompat.getInsetsController(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
    }
}

enum class Tab(val label: String, val title: String, val icon: ImageVector) {
    STATUS("Status", "SegAP", Icons.Default.WifiTethering),
    HOTSPOT("Hotspot", "Hotspot settings", Icons.Default.Settings),
    NETWORKS("Networks", "Networks", Icons.Default.Lan),
    FIXED("Fixed IPs", "Fixed IPs & blocked devices", Icons.Default.PushPin),
    LOGS("Logs", "Logs", Icons.Default.Description),
}

/**
 * A tab's name in the bottom bar, whole at any font size: when the longest name doesn't fit its place, all of them
 * get smaller, by as much as that one needs.
 */
@Composable
private fun TabLabel(tab: Tab) {
    val measurer = rememberTextMeasurer()
    val style = LocalTextStyle.current
    BoxWithConstraints {
        val room = constraints.maxWidth
        val fitted = remember(measurer, style, room, LocalDensity.current) {
            fun fits(size: TextUnit) = Tab.entries.all {
                measurer.measure(it.label, style.copy(fontSize = size), softWrap = false, maxLines = 1).size.width <= room
            }
            generateSequence(style.fontSize) { it * 0.95f }.take(20).let { sizes -> sizes.firstOrNull(::fits) ?: sizes.last() }
        }
        Text(tab.label, fontSize = fitted, maxLines = 1, softWrap = false)
    }
}

/** One snackbar host for all tabs. */
val LocalSnackbar = staticCompositionLocalOf<SnackbarHostState> { error("no snackbar host") }

/**
 * Shows a snackbar from a screen that may close right away (an editor saving): it outlives the screen, so the
 * message still shows on the tab underneath.
 */
val LocalShowMessage = staticCompositionLocalOf<(String) -> Unit> { error("no message host") }

/** A full-screen editor or page over the tabs. */
sealed interface Overlay {
    /** The Wi-Fi network editor; [groupId] null = a new network. */
    data class Network(val groupId: String?) : Overlay
    data class UsbLinkEditor(val linkId: String) : Overlay
    /** Manage RC32: the board of USB link [linkId]. */
    data class Rc32(val linkId: String) : Overlay
    /** The RC32's own web pages, inside SegAP. */
    data class Rc32Web(val linkId: String) : Overlay
    /** Every device SegAP knows of, as a map and a list. */
    data object NetworkMap : Overlay
    /** The management server: enrollment, connection, location sharing. */
    data object Management : Overlay
}

/** [onListening]: called once the screen listens for "an RC32 was plugged in" (see [HotspotController.usbAttached]). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AppRoot(onListening: () -> Unit = {}) {
    var tab by rememberSaveable { mutableStateOf(Tab.STATUS) }
    // Editors and pages open over the tabs; the last one is on top (Manage RC32 opens the web page or the link
    // editor over itself, and Back returns to it).
    // Not saveable: the editors' fields aren't, so restoring one after the activity is recreated would show the saved
    // values instead of the edits. The tab is saved.
    var overlays by remember { mutableStateOf(listOf<Overlay>()) }
    val tabStates = rememberSaveableStateHolder()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val showMessage: (String) -> Unit = remember { { msg -> scope.launch { snackbar.showSnackbar(msg) } } }

    fun open(o: Overlay) { overlays = overlays + o }
    fun close() { overlays = overlays.dropLast(1) }
    /** [o] is done (it may not be on top: one whose link was deleted closes itself from below). */
    fun close(o: Overlay) {
        val i = overlays.lastIndexOf(o)
        if (i >= 0) overlays = overlays.filterIndexed { j, _ -> j != i }
    }
    /** Manage RC32 and its link's editor open each other: going "to" the one underneath goes back to it. */
    fun openOrBack(o: Overlay) { if (overlays.getOrNull(overlays.size - 2) == o) close() else open(o) }

    BackHandler(enabled = overlays.isNotEmpty() || tab != Tab.STATUS) {
        if (overlays.isNotEmpty()) close() else tab = Tab.STATUS
    }

    // An RC32 was plugged in and Android opened SegAP for it: show it in the Networks tab, unless it is one SegAP
    // knows already (an RC32 restarting after a change of direction comes back as "plugged in") or the user is in the
    // middle of something (an editor or Manage RC32 is open).
    LaunchedEffect(Unit) {
        // Listening before the activity hands over its start intent: an event nobody hears is lost.
        launch(start = CoroutineStart.UNDISPATCHED) {
            HotspotController.usbAttached.collect { a ->
                val c = HotspotController.config.value
                val known = a.serial?.let { s -> c.usbLinks.any { it.serial == s } }
                    ?: HotspotController.usbSwitching.value.isNotEmpty()
                if (!known && overlays.isEmpty()) tab = Tab.NETWORKS
                // The controller looks for the board at once already (it refreshes on the event).
            }
        }
        onListening()
    }

    // An enrollment link, or the management notification, opens the Management screen (once, on top).
    LaunchedEffect(Unit) {
        MgmtAgent.showScreen.collect { show ->
            if (!show) return@collect
            if (Overlay.Management !in overlays) open(Overlay.Management)
            MgmtAgent.screenShown()
        }
    }

    // Poll engine status while the app is visible.
    val lifecycleOwner = LocalLifecycleOwner.current
    LaunchedEffect(lifecycleOwner) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            HotspotController.onVisible()
            while (true) {
                HotspotController.refresh()
                delay(2_000)
            }
        }
    }

    // Full screen draws under the camera cutout; keep content clear of it.
    Box(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface).windowInsetsPadding(WindowInsets.displayCutout),
    ) {
        CompositionLocalProvider(LocalSnackbar provides snackbar, LocalShowMessage provides showMessage) {
            // The ones below the top stay composed but aren't placed (not drawn, no input, not read out): coming back
            // to an editor from Manage RC32 must find its unsaved fields as they were.
            if (overlays.isNotEmpty()) Layout(
                content = {
                    overlays.forEach { o ->
                        // One node per overlay, whatever the screen emits (one that closes itself emits none).
                        key(o) { Box(Modifier.fillMaxSize()) { OverlayScreen(o, close = { close(o) }, open = ::open, openOrBack = ::openOrBack) } }
                    }
                },
                modifier = Modifier.fillMaxSize(),
            ) { measurables, constraints ->
                val top = measurables.last().measure(constraints)
                layout(top.width, top.height) { top.place(0, 0) }
            } else Scaffold(
                topBar = {
                    Column {
                        TopAppBar(title = { Text(tab.title) })
                        // Edits now happen on several tabs; the Status card has its own Apply button.
                        if (tab != Tab.STATUS) PendingChangesBar()
                    }
                },
                bottomBar = {
                    NavigationBar {
                        Tab.entries.forEach { t ->
                            NavigationBarItem(
                                selected = t == tab,
                                onClick = { tab = t },
                                icon = { Icon(t.icon, contentDescription = null) },
                                label = { TabLabel(t) },
                            )
                        }
                    }
                },
                snackbarHost = { SnackbarHost(snackbar) },
            ) { padding ->
                // Each tab keeps its scroll position and unsaved edits while you visit the others.
                tabStates.SaveableStateProvider(tab.name) {
                    TabContent(tab, padding, onOpen = ::open)
                }
            }
        }
    }
}

@Composable
private fun OverlayScreen(o: Overlay, close: () -> Unit, open: (Overlay) -> Unit, openOrBack: (Overlay) -> Unit) {
    when (o) {
        is Overlay.Network -> GroupEditScreen(groupId = o.groupId, onDone = close)
        is Overlay.UsbLinkEditor ->
            if (runsSegap(o.linkId)) LinuxLinkEditScreen(id = o.linkId, onDone = close, onOpenPage = { openOrBack(Overlay.Rc32(o.linkId)) })
            else UsbLinkEditScreen(id = o.linkId, onDone = close, onManage = { openOrBack(Overlay.Rc32(o.linkId)) })
        // A board that runs SegAP itself is managed on its own page, all of it.
        is Overlay.Rc32 -> if (runsSegap(o.linkId)) LinuxPageScreen(linkId = o.linkId, onDone = close) else Rc32Screen(
            linkId = o.linkId,
            onDone = close,
            onOpenWeb = { open(Overlay.Rc32Web(o.linkId)) },
            onChangeDirection = { openOrBack(Overlay.UsbLinkEditor(o.linkId)) },
        )
        is Overlay.Rc32Web -> Rc32WebScreen(linkId = o.linkId, onDone = close)
        Overlay.NetworkMap -> NetworkMapScreen(onDone = close, onManageRc32 = { open(Overlay.Rc32(it)) })
        Overlay.Management -> MgmtScreen(onDone = close)
    }
}

/** The board of link [linkId] runs SegAP itself, as of when the screen opened: a screen never turns into the other kind. */
@Composable
private fun runsSegap(linkId: String): Boolean =
    remember { HotspotController.config.value.usbLink(linkId)?.let { LinuxBoards.isLinux(it.serial) } == true }

@Composable
private fun TabContent(tab: Tab, padding: PaddingValues, onOpen: (Overlay) -> Unit) {
    when (tab) {
        Tab.STATUS -> StatusTab(padding, onOpenMap = { onOpen(Overlay.NetworkMap) })
        Tab.HOTSPOT -> HotspotTab(padding, onOpenManagement = { onOpen(Overlay.Management) })
        Tab.NETWORKS -> NetworksTab(
            padding,
            onEditGroup = { onOpen(Overlay.Network(it)) },
            onEditUsbLink = { onOpen(Overlay.UsbLinkEditor(it)) },
            onManageRc32 = { onOpen(Overlay.Rc32(it)) },
        )
        Tab.FIXED -> FixedIpsTab(padding)
        Tab.LOGS -> LogsTab(padding)
    }
}
