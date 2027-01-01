package com.oshri.multihotspot.ui

import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.compose.animation.core.VectorConverter
import androidx.compose.animation.core.animate
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.FitScreen
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Remove
import androidx.compose.material.icons.filled.Router
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Card
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.oshri.multihotspot.HotspotController
import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.netmap.CrossLink
import com.oshri.multihotspot.netmap.LinkProber
import com.oshri.multihotspot.netmap.LinkStatus
import com.oshri.multihotspot.netmap.MapColor
import com.oshri.multihotspot.netmap.MapConn
import com.oshri.multihotspot.netmap.MapKind
import com.oshri.multihotspot.netmap.MapLayout
import com.oshri.multihotspot.netmap.MapNode
import com.oshri.multihotspot.netmap.NetworkMap
import com.oshri.multihotspot.netmap.Reply
import com.oshri.multihotspot.netmap.layoutKey
import com.oshri.multihotspot.netmap.layoutMap
import com.oshri.multihotspot.mgmt.MgmtAgent
import com.oshri.multihotspot.rc32.LinuxBoards
import com.oshri.multihotspot.rc32.Rc32Manager
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import java.util.Locale
import kotlin.math.roundToInt

/**
 * The network map (over the tabs): every device SegAP knows of, the phone's hotspot devices and the HaLow networks
 * behind its RC32s, as a map ([NetworkMap], laid out like HaLowRouter's) and as a list, each device's addresses ready
 * to copy. [onManageRc32] opens Manage RC32 for a link's board. HaLowRouter units show their signed management and,
 * while the phone is enrolled with a management server, open their page there ([MANAGE_ON_SERVER]).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NetworkMapScreen(onDone: () -> Unit, onManageRc32: (String) -> Unit) {
    val config by HotspotController.config.collectAsStateWithLifecycle()
    val status by HotspotController.status.collectAsStateWithLifecycle()
    val usb by HotspotController.usb.collectAsStateWithLifecycle()
    val rc32 by Rc32Manager.states.collectAsStateWithLifecycle()
    val linuxKnown by LinuxBoards.known.collectAsStateWithLifecycle()
    val linuxStates by LinuxBoards.states.collectAsStateWithLifecycle()
    val mgmt by MgmtAgent.settings.collectAsStateWithLifecycle()
    val serverUrl = mgmt?.takeIf { !it.removed }?.serverUrl
    val uri = LocalUriHandler.current
    val caps = capabilities()
    val context = LocalContext.current
    val phoneName = remember {
        Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() } ?: Build.MODEL
    }
    val upstream = status.upstream.takeIf { it.isNotBlank() }?.let { HotspotController.upstreamName(it) }
    val probes by LinkProber.results.collectAsStateWithLifecycle()
    // While the map is on screen: the phone pings its neighbours, and the RC32s' status (their signal readings)
    // comes every 5 s.
    val targets by rememberUpdatedState(NetworkMap.probeTargets(config, status.clients, usb))
    val lifecycleOwner = LocalLifecycleOwner.current
    LaunchedEffect(lifecycleOwner) {
        lifecycleOwner.repeatOnLifecycle(Lifecycle.State.STARTED) {
            Rc32Manager.holdFastStatus()
            try {
                LinkProber.run { targets }
            } finally {
                Rc32Manager.releaseFastStatus()
            }
        }
    }
    // Built again every 5 s even when nothing new came: readings age out (an RC32 that stopped answering).
    val tick by produceState(0) { while (true) { delay(5_000); value++ } }
    val map = remember(config, status.clients, status.state, caps.firewall, usb, rc32, linuxKnown, linuxStates, upstream, phoneName, probes, tick) {
        NetworkMap.build(
            config = config, clients = status.clients, hotspotRunning = status.state == EngineState.RUNNING,
            gatewaysKnown = caps.firewall, usb = usb, rc32 = rc32, upstream = upstream, phoneName = phoneName,
            probes = probes, nowMs = System.currentTimeMillis(), linux = LinuxBoards.ofLinks(config, linuxKnown, linuxStates),
        )
    }
    // Laid out again only when the tree changes, not with each ping or signal reading (every few seconds).
    val layout = remember(layoutKey(map)) { layoutMap(map) }
    val copy = rememberCopier()

    var tab by rememberSaveable { mutableStateOf(0) }
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    // "Show on map" from the list: the map centres on it once (a new request each time, even for the same box) and
    // keeps it highlighted until another box is tapped.
    var focus by remember { mutableStateOf<Pair<String, Int>?>(null) }
    var highlight by rememberSaveable { mutableStateOf<String?>(null) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("Network map") },
                navigationIcon = { IconButton(onClick = onDone) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back") } },
                actions = {
                    IconButton(onClick = { config.usbLinks.forEach { Rc32Manager.refreshNow(it.id); LinuxBoards.refresh(it.serial) } }) {
                        Icon(Icons.Default.Refresh, contentDescription = "Refresh")
                    }
                    IconButton(onClick = { copy(devicesTable(map, layout.order), "the device list") }) {
                        Icon(Icons.Default.ContentCopy, contentDescription = "Copy the device list")
                    }
                },
            )
        },
        snackbarHost = { SnackbarHost(LocalSnackbar.current) },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            PrimaryTabRow(selectedTabIndex = tab) {
                Tab(selected = tab == 0, onClick = { tab = 0 }, text = { Text("Map") })
                Tab(selected = tab == 1, onClick = { tab = 1 }, text = { Text("Devices (${map.devices.size})") })
            }
            if (map.notes.isNotEmpty()) Text(
                map.notes.joinToString("\n"),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
            when (tab) {
                0 -> MapView(
                    map, layout, selected, highlight, focus,
                    onSelect = { selected = it; highlight = null },
                    onFocusHandled = { focus = null },
                )
                else -> DeviceList(map, layout, onSelect = { selected = it }, onCopy = copy)
            }
        }
    }

    selected?.let { key ->
        // An RC32 that hadn't answered (link:<id>) becomes unit:<name> once it does: the sheet stays on it.
        val node = map[key] ?: key.takeIf { it.startsWith("link:") }?.removePrefix("link:")?.let { id -> map.nodes.firstOrNull { it.linkId == id } }
        if (node == null) selected = null
        else {
            if (node.key != key) selected = node.key
            DeviceSheet(
                node = node,
                map = map,
                onCopy = copy,
                onDismiss = { selected = null },
                onShowOnMap = if (tab != 0) ({ selected = null; highlight = node.key; tab = 0; focus = node.key to ((focus?.second ?: 0) + 1) }) else null,
                onManage = node.linkId?.let { id -> { selected = null; onManageRc32(id) } },
                onManageOnServer = serverUrl?.let { url -> node.mgmt?.fm?.let { fm -> { uri.openUri(serverUnitUrl(url, fm)) } } },
            )
        }
    }
}

/**
 * Copies text; a message says so where Android doesn't (its own copy notice came with Android 13). A toast, not a
 * snackbar: most copy buttons are in a bottom sheet, a window of its own that would hide a snackbar.
 */
@Composable
internal fun rememberCopier(): (String, String) -> Unit {
    val clipboard = LocalClipboardManager.current
    val context = LocalContext.current
    return remember(clipboard, context) {
        var last: Toast? = null
        { text, what ->
            clipboard.setText(AnnotatedString(text))
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                last?.cancel()
                last = Toast.makeText(context, "Copied $what", Toast.LENGTH_SHORT).also { it.show() }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------------- colours

private val CONN_LIGHT = mapOf(
    MapConn.HALOW to Color(0xFF0B6BCB), MapConn.HALOW_MESH to Color(0xFF8250DF), MapConn.WIFI to Color(0xFF1A7F37),
    MapConn.ETHERNET to Color(0xFF9A7B00), MapConn.USB to Color(0xFFCF222E),
)
/** Also the widget's (it is dark). */
internal val CONN_DARK = mapOf(
    MapConn.HALOW to Color(0xFF4C9BE8), MapConn.HALOW_MESH to Color(0xFFA371F7), MapConn.WIFI to Color(0xFF3FB950),
    MapConn.ETHERNET to Color(0xFFD4A72C), MapConn.USB to Color(0xFFF85149),
)

/**
 * A connection colour: the app's network and link colours for the phone's own, HaLowRouter's inside the HaLow network
 * (Ethernet and USB moved off the networks' orange and pink).
 */
@Composable
private fun MapColor.resolve(): Color {
    val dark = MaterialTheme.colorScheme.surface.luminance() < 0.5f
    return when (this) {
        is MapColor.Group -> groupColor(index)
        is MapColor.Link -> usbLinkColor(index)
        is MapColor.Conn -> (if (dark) CONN_DARK else CONN_LIGHT)[conn] ?: MaterialTheme.colorScheme.outline
        MapColor.Muted -> MaterialTheme.colorScheme.outline
    }
}

/** The legend's name for a colour. */
private fun legendName(n: MapNode): String? = when (val c = n.color) {
    is MapColor.Group -> n.connDetail
    is MapColor.Link -> "USB · ${n.connDetail ?: "link"}"
    is MapColor.Conn -> if (c.conn == MapConn.USB) "USB (on an RC32)" else c.conn.label
    MapColor.Muted -> null
}

// ---------------------------------------------------------------------------------------------------- the map

private const val MIN_SCALE = 0.35f
private const val MAX_SCALE = 2.5f

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MapView(
    map: NetworkMap,
    layout: MapLayout,
    selected: String?,
    highlight: String?,
    focus: Pair<String, Int>?,
    onSelect: (String) -> Unit,
    onFocusHandled: () -> Unit,
) {
    // The gesture handlers outlive recompositions (restarting them on every refresh would cut a pinch short): they
    // read the layout through this.
    val current by rememberUpdatedState(layout)
    val density = LocalDensity.current
    val dp = density.density
    var view by remember { mutableStateOf(IntSize.Zero) }
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    var anim by remember { mutableStateOf<Job?>(null) }
    var fitted by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    /** Keeps some of the map in view whatever the pan; centred on an axis where map and view are both tiny. */
    fun clamp(o: Offset, s: Float): Offset {
        val m = 64 * dp
        fun axis(v: Float, size: Float, viewSize: Int): Float {
            val lo = -(size - m)
            val hi = viewSize - m
            return if (lo <= hi) v.coerceIn(lo, hi) else (viewSize - size) / 2f
        }
        return Offset(axis(o.x, current.width * dp * s, view.width), axis(o.y, current.height * dp * s, view.height))
    }

    fun moveTo(target: Offset, animate: Boolean) {
        anim?.cancel()
        if (!animate) { offset = target; return }
        anim = scope.launch { animate(Offset.VectorConverter, offset, target) { v, _ -> offset = v } }
    }

    /** The whole width in view if it can be read, else the phone in the middle. */
    fun fit(animate: Boolean) {
        if (view.width == 0) return
        // All of it if it fits readably, else the full width (the rest is a pan away).
        val s = minOf(view.width / (current.width * dp), view.height / ((current.height + 16) * dp)).coerceIn(0.55f, 1.25f)
        val w = current.width * dp * s
        val x = if (w <= view.width) (view.width - w) / 2 else view.width / 2f - (current.center(NetworkMap.PHONE)?.x ?: 0f) * dp * s
        scale = s
        moveTo(clamp(Offset(x, 8 * dp), s), animate)
    }

    fun centerOn(key: String) {
        val c = current.center(key) ?: return
        if (scale < 0.8f) scale = 0.8f
        moveTo(clamp(Offset(view.width / 2f - c.x * dp * scale, view.height / 2f - c.y * dp * scale), scale), true)
    }

    fun zoomBy(f: Float, at: Offset = Offset(view.width / 2f, view.height / 2f)) {
        val s = (scale * f).coerceIn(MIN_SCALE, MAX_SCALE)
        val o = at - (at - offset) * (s / scale)
        scale = s
        moveTo(clamp(o, s), false)
    }

    // The first view: all of it, unless "Show on map" brought it here (then that box, once the map has a size).
    LaunchedEffect(view, layout.width) { if (view.width > 0 && !fitted && focus == null) { fit(false); fitted = true } }
    LaunchedEffect(focus) {
        val key = focus?.first ?: return@LaunchedEffect
        snapshotFlow { view }.first { it.width > 0 }
        fitted = true
        centerOn(key)
        onFocusHandled()
    }

    val onlyPhone = map.nodes.size <= 2
    Column(Modifier.fillMaxSize()) {
        Box(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                .clipToBounds()
                .background(MaterialTheme.colorScheme.surfaceContainerLow)
                .onSizeChanged { view = it }
                .pointerInput(Unit) {
                    detectTransformGestures { centroid, pan, zoom, _ ->
                        val s = (scale * zoom).coerceIn(MIN_SCALE, MAX_SCALE)
                        val o = centroid - (centroid - offset) * (s / scale) + pan
                        scale = s
                        moveTo(clamp(o, s), false)
                    }
                }
                .pointerInput(Unit) { detectTapGestures(onDoubleTap = { zoomBy(if (scale < 1.2f) 1.6f else 1 / 1.6f, it) }) },
        ) {
            // A diagram: it zooms itself, so the font scale doesn't apply inside (the boxes are fixed in size).
            CompositionLocalProvider(LocalDensity provides Density(density.density, 1f)) {
                Box(
                    Modifier
                        .wrapContentSize(Alignment.TopStart, unbounded = true)
                        .graphicsLayer {
                            transformOrigin = TransformOrigin(0f, 0f)
                            scaleX = scale
                            scaleY = scale
                            translationX = offset.x
                            translationY = offset.y
                        }
                        .requiredSize(layout.width.dp, layout.height.dp),
                ) {
                    MapLines(layout, map)
                    layout.labels.forEach { l ->
                        if (l.text.isNotEmpty()) Text(
                            l.text,
                            fontSize = 10.sp,
                            lineHeight = 12.sp,
                            color = l.color.resolve(),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            // Within its half of the slot (the full name is on the box and in its details).
                            modifier = Modifier.offset(l.at.x.dp, (l.at.y - MapLayout.LABEL_LINE).dp).widthIn(max = MapLayout.LABEL_W.dp),
                        )
                        // A router's link, left of its line (an end device has it on its box).
                        val n = map[l.key]
                        if (n != null && n.kind != MapKind.DEVICE) n.link?.let { link ->
                            EdgeLink(
                                link,
                                Modifier.offset((l.at.x - 5 - MapLayout.LINK_GAP - MapLayout.LINK_W).dp, (l.at.y - 2 * MapLayout.LABEL_LINE).dp),
                            )
                        }
                    }
                    layout.boxes.forEach { (key, at) ->
                        // Highlighted: the one whose details are open, or the last one "Show on map" went to.
                        map[key]?.let { n ->
                            val cross = boxCross(key, map, layout)
                            MapBox(n, cross, selected == key || highlight == key, Modifier.offset(at.x.dp, at.y.dp)) { onSelect(key) }
                        }
                    }
                }
            }
            if (onlyPhone) Text(
                "No devices yet. Start the hotspot, or plug in an RC32, to see what is connected.",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.align(Alignment.BottomCenter).padding(24.dp),
            )
            Column(Modifier.align(Alignment.BottomEnd).padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                FilledTonalIconButton(onClick = { zoomBy(1.3f) }) { Icon(Icons.Default.Add, contentDescription = "Zoom in") }
                FilledTonalIconButton(onClick = { zoomBy(1 / 1.3f) }) { Icon(Icons.Default.Remove, contentDescription = "Zoom out") }
                FilledTonalIconButton(onClick = { fit(true) }) { Icon(Icons.Default.FitScreen, contentDescription = "Fit the map") }
            }
        }
        // Legend: the connections on the map, then how to use it.
        val legend = map.nodes.mapNotNull { n -> legendName(n)?.let { it to n.color } }.distinct()
        FlowRow(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            legend.forEach { (name, color) ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(width = 14.dp, height = 3.dp).background(color.resolve()))
                    Spacer(Modifier.width(4.dp))
                    Text(name, style = MaterialTheme.typography.labelSmall)
                }
            }
            if (map.nodes.any { it.upstream }) Text(
                "upstream: that unit's own HaLow router, where its internet comes from",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            linkLegend(map).forEach {
                Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (layout.lines.any { it.cross }) Text(
                "a line just below two boxes: the link between them, its signal and ping on the last line of the remote end's box",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            val links = map.nodes.mapNotNull { it.link } + map.crossLinks.mapNotNull { it.link }
            if (links.any { it.reply == Reply.NO_REPLY }) Text(
                "dashed: no reply to pings (many devices don't answer them)",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                "Tap a box for its addresses · pinch or double-tap to zoom",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun MapLines(layout: MapLayout, map: NetworkMap) {
    val colors = layout.lines.map { it.color.resolve() }
    // A link whose pings get no reply: dashed, still in its connection's colour (it may well be up: many devices
    // don't answer pings). Dashed ones first, so a stretch shared with a sibling's line stays solid.
    val dashed = layout.lines.map { l ->
        val link = l.key?.let { k -> if (l.cross) map.crossLinks.firstOrNull { it.childKey == k }?.link else map[k]?.link }
        link?.reply == Reply.NO_REPLY
    }
    val order = layout.lines.indices.sortedBy { !dashed[it] }
    Canvas(Modifier.fillMaxSize()) {
        order.forEach { i ->
            val l = layout.lines[i]
            val path = Path()
            l.points.forEachIndexed { j, p -> if (j == 0) path.moveTo(p.x.dp.toPx(), p.y.dp.toPx()) else path.lineTo(p.x.dp.toPx(), p.y.dp.toPx()) }
            val dash = if (!dashed[i]) null else if (l.thick) floatArrayOf(3.dp.toPx(), 2.dp.toPx()) else floatArrayOf(6.dp.toPx(), 4.dp.toPx())
            drawPath(path, colors[i], style = Stroke(width = (if (l.thick) 3f else 1.5f).dp.toPx(), pathEffect = dash?.let { PathEffect.dashPathEffect(it) }))
        }
    }
}

/** A router's link on the map, right-aligned left of its line: the signal at each end, then the ping. */
@Composable
private fun EdgeLink(link: LinkStatus, modifier: Modifier) {
    val lines = listOf(signalParts(link, twoSided = true), pingParts(link)).filter { it.isNotEmpty() }
    if (lines.isEmpty()) return
    val palette = qualityPalette()
    Column(
        modifier.size(MapLayout.LINK_W.dp, (2 * MapLayout.LABEL_LINE).dp),
        verticalArrangement = Arrangement.Bottom,
        horizontalAlignment = Alignment.End,
    ) {
        lines.forEach {
            Text(
                styled(it, palette), fontSize = 10.sp, lineHeight = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.End, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

/** [cross]: the link [n] connects through to another box the tree doesn't join it to: its fourth line. */
@Composable
private fun MapBox(n: MapNode, cross: CrossLink?, selected: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val me = n.kind == MapKind.PHONE
    val border = when {
        selected -> scheme.primary
        me -> scheme.primary
        else -> scheme.outlineVariant
    }
    val shape = RoundedCornerShape(6.dp)
    // An end device's link, or a cross link: its fourth line. Other boxes have three lines (Internet two), centred.
    val link = if (n.kind == MapKind.DEVICE) n.link?.let { linkParts(it) }.orEmpty() else cross?.link?.let { linkParts(it, twoSided = true) }.orEmpty()
    Column(
        modifier
            .size(MapLayout.BOX_W.dp, MapLayout.BOX_H.dp)
            .alpha(if (n.active) 1f else 0.55f)
            .clip(shape)
            .background(if (me || selected) scheme.primaryContainer else scheme.surface)
            .border(if (me || selected) 2.dp else 1.dp, border, shape)
            .then(if (n.kind == MapKind.INTERNET) Modifier else Modifier.clickable(onClick = onClick))
            .semantics(mergeDescendants = true) {
                if (n.kind != MapKind.INTERNET) role = Role.Button
                contentDescription = listOfNotNull(
                    n.name, if (n.kind == MapKind.INTERNET) null else ipText(n), n.connLabel.ifBlank { null }, plain(link).ifEmpty { null },
                ).joinToString(", ")
            }
            .padding(horizontal = 7.dp, vertical = 4.dp),
        verticalArrangement = if (n.kind == MapKind.DEVICE || link.isNotEmpty()) Arrangement.Top else Arrangement.Center,
    ) {
        Text(
            n.name, fontSize = 12.sp, lineHeight = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis,
            color = if (me || selected) scheme.onPrimaryContainer else scheme.onSurface,
        )
        if (n.kind == MapKind.INTERNET) n.connDetail?.let {
            Text("via $it", fontSize = 11.sp, lineHeight = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = scheme.onSurfaceVariant)
        } else {
            Text(
                ipText(n), fontSize = 11.sp, lineHeight = 14.sp, fontFamily = FontFamily.Monospace, maxLines = 1,
                color = if (me || selected) scheme.onPrimaryContainer else scheme.onSurface,
            )
            Text(
                n.note ?: if (me) "this phone" else n.connLabel.ifBlank { if (n.isRouter) "router" else "" },
                fontSize = 10.sp, lineHeight = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                color = if (n.note != null) scheme.error else if (me) scheme.onPrimaryContainer else n.color.resolve(),
            )
            if (link.isNotEmpty()) Text(
                styled(link, qualityPalette()), fontSize = 10.sp, lineHeight = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                color = if (selected) scheme.onPrimaryContainer else scheme.onSurfaceVariant,
            )
        }
    }
}

// ---------------------------------------------------------------------------------------------------- the list

private enum class Sort(val label: String) { MAP("Map order"), NAME("Name"), IP("IP"), CONN("Connection") }

@Composable
private fun DeviceList(map: NetworkMap, layout: MapLayout, onSelect: (String) -> Unit, onCopy: (String, String) -> Unit) {
    var query by rememberSaveable { mutableStateOf("") }
    var sort by rememberSaveable { mutableStateOf(Sort.MAP) }
    val pos = remember(layout) { layout.order.withIndex().associate { (i, k) -> k to i } }
    val rows = remember(map, query, sort) {
        val q = query.trim().lowercase()
        map.devices
            .filter { n ->
                q.isEmpty() || listOfNotNull(n.name, n.ip, n.mac, n.through, n.connLabel).any { it.lowercase().contains(q) } ||
                    n.addresses.any { it.ip.contains(q) }
            }
            .let { l ->
                when (sort) {
                    Sort.MAP -> l.sortedBy { pos[it.key] ?: Int.MAX_VALUE }
                    Sort.NAME -> l.sortedWith(compareBy({ it.hostname == null && it.kind != MapKind.PHONE }, { it.name.lowercase() }))
                    Sort.IP -> l.sortedWith(compareBy({ ipSortKey(it.ip) == null }, { ipSortKey(it.ip) ?: 0L }))
                    Sort.CONN -> l.sortedWith(compareBy({ it.connLabel.ifBlank { "~" } }, { it.name.lowercase() }))
                }
            }
    }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item {
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                singleLine = true,
                placeholder = { Text("Search name, IP or MAC") },
                leadingIcon = { Icon(Icons.Default.Search, contentDescription = null) },
                trailingIcon = { if (query.isNotEmpty()) IconButton(onClick = { query = "" }) { Icon(Icons.Default.Clear, contentDescription = "Clear search") } },
                modifier = Modifier.fillMaxWidth(),
            )
        }
        item {
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Sort.entries.forEach { s -> FilterChip(selected = sort == s, onClick = { sort = s }, label = { Text(s.label) }) }
            }
        }
        // What the link values say, as under the map.
        val legend = linkLegend(map)
        if (legend.isNotEmpty()) item {
            Text(
                legend.joinToString("\n"),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 4.dp),
            )
        }
        if (rows.isEmpty()) item {
            Text(
                if (query.isBlank()) "No devices." else "No device matches \"${query.trim()}\".",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(horizontal = 4.dp),
            )
        }
        items(rows, key = { it.key }) { n -> DeviceRow(n, map, onClick = { onSelect(n.key) }, onCopy = onCopy) }
    }
}

@Composable
private fun DeviceRow(n: MapNode, map: NetworkMap, onClick: () -> Unit, onCopy: (String, String) -> Unit) {
    Card(Modifier.fillMaxWidth().alpha(if (n.active) 1f else 0.6f).clickable(onClick = onClick)) {
        Row(Modifier.padding(start = 12.dp, top = 10.dp, bottom = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(10.dp).background(n.color.resolve(), CircleShape))
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(n.name, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    when {
                        n.kind == MapKind.PHONE -> { Spacer(Modifier.width(6.dp)); Tag("this phone") }
                        n.isRouter -> { Spacer(Modifier.width(6.dp)); Tag("router") }
                    }
                    n.mgmt?.let { unitMgmtTag(it) }?.let { Spacer(Modifier.width(6.dp)); Tag(it) }
                }
                Text(
                    listOfNotNull(ipText(n), n.connLabel.ifBlank { null }).joinToString(" · "),
                    style = MaterialTheme.typography.bodyMedium,
                )
                listOfNotNull(n.mac, n.through?.let { "via $it" }).takeIf { it.isNotEmpty() }?.let { parts ->
                    Text(
                        parts.joinToString(" · "),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                // Its link: the signal at each end, the ping (as on the map); or the signal alone, as known.
                val link = n.link?.let { linkParts(it, twoSided = n.isRouter) }.orEmpty().ifEmpty { n.rssi?.let { listOf(Part("$it dBm", signalQuality(it))) }.orEmpty() }
                if (link.isNotEmpty()) Text(
                    styled(link, qualityPalette()),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                // Its links to boxes the tree doesn't join it to: the title, then the values on a line of their own, so
                // a long name can't cut them off.
                map.crossLinksOf(n.key).forEach { cl ->
                    val (title, values) = crossRow(cl, n.key, map)
                    Text(
                        title,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (values.isNotEmpty()) Text(
                        styled(values, qualityPalette()),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                n.note?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
            }
            IconButton(onClick = { n.ip?.let { onCopy(it, it) } }, enabled = n.ip != null) {
                Icon(Icons.Default.ContentCopy, contentDescription = "Copy ${n.name}'s IP address")
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------------- details

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun DeviceSheet(
    node: MapNode,
    map: NetworkMap,
    onCopy: (String, String) -> Unit,
    onDismiss: () -> Unit,
    onShowOnMap: (() -> Unit)?,
    onManage: (() -> Unit)?,
    onManageOnServer: (() -> Unit)?,
) {
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        // Scrolls: an RC32 has several addresses, and landscape or a large font leaves little height.
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (node.isRouter) Icon(Icons.Default.Router, contentDescription = null, modifier = Modifier.padding(end = 8.dp))
                Text(node.name, style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f, fill = false))
                if (node.kind == MapKind.PHONE) { Spacer(Modifier.width(8.dp)); Tag("this phone") }
            }
            node.note?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error) }
            Spacer(Modifier.height(4.dp))

            // Addresses first, each with its copy button.
            val addrs = node.addresses.ifEmpty { listOfNotNull(node.ip?.let { com.oshri.multihotspot.netmap.MapAddress("IP address", it) }) }
            if (addrs.isEmpty()) CopyRow("IP address", null, onCopy)
            addrs.forEach { CopyRow(it.label, it.ip, onCopy) }
            // The phone's own MAC isn't known to SegAP (Android hides it); every other device has one.
            if (node.mac != null || node.kind != MapKind.PHONE) CopyRow("MAC address", node.mac, onCopy)
            if (node.hostname != null) CopyRow("Name", node.hostname, onCopy)
            // How the management server knows a HaLowRouter unit (its USB serial, for an RC32).
            node.mgmt?.fm?.takeIf { !it.equals(node.mac, ignoreCase = true) }?.let { CopyRow("Factory MAC", it, onCopy) }
            HorizontalDivider(Modifier.padding(vertical = 6.dp))

            InfoRow("Connection", node.connLabel.ifBlank { null })
            InfoRow("Connected through", node.through)
            // Drawn above the box the map hangs it from: say which way the link goes.
            if (node.upstream) InfoRow("Router of", map[node.parentKey ?: ""]?.name)
            // Its link to the box it hangs from: the ping, and the signal as each end hears the other.
            node.link?.let { l -> InfoRow("Ping", pingText(l, map[NetworkMap.PHONE]?.name)) }
            val signals = signalsAt(node, map)
            signals.forEach { (who, rssi) -> InfoRow("Signal at $who", signalText(rssi)) }
            if (signals.isEmpty()) InfoRow("Signal", node.rssi?.let { signalText(it) })
            InfoRow("Link rate", node.link?.let { rateText(it) })
            // Its links to boxes the tree doesn't join it to (two RC32s on the phone's USB, one the other's client).
            map.crossLinksOf(node.key).forEach { cl ->
                Text(crossTitle(cl, node.key, map), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 6.dp))
                val l = cl.link
                if (l == null) InfoRow("Status", "nothing measured yet")
                else {
                    InfoRow("Ping", pingText(l, map[NetworkMap.PHONE]?.name))
                    crossSignals(cl, map).forEach { (who, rssi) -> InfoRow("Signal at $who", signalText(rssi)) }
                }
            }
            InfoRow("Last seen", node.lastSeenS?.let { ago(it) } ?: if (!node.active) "a while ago" else null)
            InfoRow("Model", node.model)
            InfoRow("Firmware", node.firmware)
            InfoRow("Management", node.mgmt?.let { unitMgmtText(it) })
            val kids = map.children(node.key)
            if (node.kind != MapKind.INTERNET && kids.isNotEmpty()) InfoRow("Connected to it", "${kids.size} device${if (kids.size == 1) "" else "s"}")

            Spacer(Modifier.height(8.dp))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = { onCopy(deviceText(node, map), "the details") }) {
                    Icon(Icons.Default.ContentCopy, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Copy all")
                }
                if (onShowOnMap != null) OutlinedButton(onClick = onShowOnMap) { Text("Show on map") }
                if (onManage != null) FilledTonalButton(onClick = onManage) { Text(if (node.segapBoard) OPEN_BOARD_PAGE else "Manage RC32") }
                if (onManageOnServer != null) OutlinedButton(onClick = onManageOnServer) { Text(MANAGE_ON_SERVER) }
            }
        }
    }
}

@Composable
private fun CopyRow(label: String, value: String?, onCopy: (String, String) -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            SelectionContainer {
                Text(value ?: "unknown", style = MaterialTheme.typography.bodyLarge, fontFamily = if (value != null) FontFamily.Monospace else null)
            }
        }
        if (value != null) IconButton(onClick = { onCopy(value, value) }) { Icon(Icons.Default.ContentCopy, contentDescription = "Copy $label") }
    }
}

@Composable
private fun InfoRow(label: String, value: String?) {
    if (value == null) return
    Row(Modifier.fillMaxWidth().padding(vertical = 2.dp)) {
        Text(label, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.width(150.dp))
        Text(value, style = MaterialTheme.typography.bodyMedium)
    }
}

// ---------------------------------------------------------------------------------------------------- text

/** The address line: like the Status tab while a hotspot device waits for its lease. */
private fun ipText(n: MapNode): String = n.ip ?: when {
    n.kind == MapKind.DEVICE && n.conn == MapConn.HOTSPOT -> "getting address..."
    else -> "IP unknown"
}

private fun ago(s: Long): String = when {
    s < 5 -> "just now"
    s < 60 -> "$s s ago"
    s < 3600 -> "${s / 60} min ago"
    else -> "${s / 3600} h ${s % 3600 / 60} min ago"
}

/** "192.168.1.20" as a number, for sorting; null if it isn't an IPv4 address. */
internal fun ipSortKey(ip: String?): Long? {
    val p = ip?.split('.')?.takeIf { it.size == 4 } ?: return null
    return p.fold(0L) { a, s -> (a shl 8) + (s.toIntOrNull()?.takeIf { it in 0..255 } ?: return null) }
}

/** One device as text, for pasting into a note or a message. */
internal fun deviceText(n: MapNode, map: NetworkMap): String = buildList {
    add(n.name)
    val addrs = n.addresses.ifEmpty { listOfNotNull(n.ip?.let { com.oshri.multihotspot.netmap.MapAddress("IP", it) }) }
    addrs.forEach { add("${it.label}: ${it.ip}") }
    n.mac?.let { add("MAC: $it") }
    n.connLabel.ifBlank { null }?.let { add("Connection: $it") }
    n.through?.let { add("Connected through: $it") }
    n.link?.let { l -> pingText(l, null)?.let { add("Ping: $it") } }
    val signals = signalsAt(n, map)
    signals.forEach { (who, rssi) -> add("Signal at $who: $rssi dBm") }
    if (signals.isEmpty()) n.rssi?.let { add("Signal: $it dBm") }
    n.link?.let { rateText(it) }?.let { add("Link rate: $it") }
    map.crossLinksOf(n.key).forEach { cl ->
        add(crossTitle(cl, n.key, map))
        cl.link?.let { l -> pingText(l, null)?.let { add("  Ping: $it") } }
        crossSignals(cl, map).forEach { (who, rssi) -> add("  Signal at $who: $rssi dBm") }
    }
    n.model?.let { add("Model: $it") }
    n.firmware?.let { add("Firmware: $it") }
    n.mgmt?.let { add("Management: ${unitMgmtText(it)}") }
    n.mgmt?.fm?.let { add("Factory MAC: $it") }
}.joinToString("\n")

/** Every device as tab-separated rows with a header (pastes into a spreadsheet as a table), in map order. */
internal fun devicesTable(map: NetworkMap, order: List<String>): String {
    val pos = order.withIndex().associate { (i, k) -> k to i }
    fun cells(l: LinkStatus?, apRssi: Int?) = listOf(
        l?.rttMs?.let { msNumber(it) } ?: "", l?.lossPct?.toString() ?: "", l?.by ?: "", apRssi?.toString() ?: "", l?.clientRssi?.toString() ?: "",
    )
    val rows = map.devices.sortedBy { pos[it.key] ?: Int.MAX_VALUE }.flatMap { n ->
        val l = n.link
        // A link the tree doesn't show: a row of its own after the box that connects through the other, named by both.
        val cross = map.crossLinks.filter { it.childKey == n.key }.map { cl ->
            val parent = map[cl.parentKey]?.name ?: ""
            (listOf("${n.name} to $parent", "", "", cl.conn?.label ?: "", parent) + cells(cl.link, cl.link?.routerRssi)).joinToString("\t")
        }
        listOf((listOf(n.name, n.ip ?: "", n.mac ?: "", n.connLabel, n.through ?: "") + cells(l, l?.routerRssi ?: n.rssi)).joinToString("\t")) + cross
    }
    val header = "Name\tIP\tMAC\tConnection\tConnected through\tPing (ms)\tLoss (%)\tPinged from\tSignal at the AP (dBm)\tSignal at the remote (dBm)"
    return (listOf(header) + rows).joinToString("\n")
}

// ---------------------------------------------------------------------------------------------------- link status

/** How good a value is: its colour. [NONE]: no reply (grey: many devices don't answer pings; never an error). */
internal enum class Quality { GOOD, FAIR, POOR, NONE }

/** A piece of link text and its quality (null: plain). */
internal data class Part(val text: String, val q: Quality? = null)

internal fun plain(parts: List<Part>): String = parts.joinToString("") { it.text }

internal fun signalQuality(rssi: Int): Quality = when (signalLevel(rssi)) {
    4, 3 -> Quality.GOOD
    2 -> Quality.FAIR
    else -> Quality.POOR
}

internal fun rttQuality(ms: Float): Quality = when {
    ms < 20f -> Quality.GOOD
    ms < 100f -> Quality.FAIR
    else -> Quality.POOR
}

/** "4", "3.5", "0.4", "<1" (HaLowRouter's 0: under a millisecond). */
internal fun msNumber(ms: Float): String = when {
    ms <= 0f -> "<1"
    ms < 0.05f -> "<0.1"
    ms < 9.95f && ms != ms.roundToInt().toFloat() -> String.format(Locale.US, "%.1f", ms)
    else -> ms.roundToInt().toString()
}

/**
 * "-61/-58 dBm": the signal at the remote end / at its access point (network roles, the same order on every edge).
 * [twoSided]: a link between two routers, where either end's reading can be the one missing: that one is a grey
 * "–", so the order still says whose the other is ("–/-58 dBm"). Otherwise (an end device: its only reading is its
 * access point's) a lone value is just itself.
 */
internal fun signalParts(l: LinkStatus, twoSided: Boolean = false): List<Part> {
    fun p(rssi: Int) = Part(rssi.toString(), signalQuality(rssi))
    val none = Part("–", Quality.NONE)
    val c = l.clientRssi
    val r = l.routerRssi
    return when {
        c != null && r != null -> listOf(p(c), Part("/"), p(r), Part(" dBm"))
        twoSided && c != null -> listOf(p(c), Part("/"), none, Part(" dBm"))
        twoSided && r != null -> listOf(none, Part("/"), p(r), Part(" dBm"))
        c != null || r != null -> listOf(p(c ?: r!!), Part(" dBm"))
        else -> emptyList()
    }
}

/** "4 ms", "4 ms · 20%" (some loss: amber), "no reply"; nothing when not measured. */
internal fun pingParts(l: LinkStatus): List<Part> {
    val rtt = l.rttMs
    val loss = l.lossPct?.takeIf { it in 1..99 }
    return when {
        l.reply == Reply.NO_REPLY -> listOf(Part("no reply", Quality.NONE))
        rtt != null -> listOf(Part("${msNumber(rtt)} ms", rttQuality(rtt))) + (loss?.let { listOf(Part(" · "), Part("$it%", Quality.FAIR)) } ?: emptyList())
        loss != null -> listOf(Part("$loss% loss", Quality.FAIR))
        else -> emptyList()
    }
}

/** On one line: "-61/-58 dBm · 4 ms" ([twoSided]: see [signalParts]). */
internal fun linkParts(l: LinkStatus, twoSided: Boolean = false): List<Part> {
    val s = signalParts(l, twoSided)
    val p = pingParts(l)
    return if (s.isNotEmpty() && p.isNotEmpty()) s + Part(" · ") + p else s + p
}

/**
 * The ping as the details say it: "3.5 ms · 0% loss · from this phone" ([phoneName]: whose pings are "this phone's";
 * null: named), with its age when not fresh; null if there was none.
 */
internal fun pingText(l: LinkStatus, phoneName: String?): String? {
    val rtt = l.rttMs
    val what = when {
        l.reply == Reply.NO_REPLY -> "no reply"
        rtt != null -> listOfNotNull("${msNumber(rtt)} ms", l.lossPct?.let { "$it% loss" }).joinToString(" · ")
        l.lossPct != null -> "${l.lossPct}% loss"
        else -> return null
    }
    val by = l.by?.let { if (it == phoneName) "from this phone" else "from $it" }
    return listOfNotNull(what, by, l.ageS?.takeIf { it >= 10 }?.let { ago(it) }).joinToString(" · ")
}

/**
 * The link's signal by who hears it: (name, dBm), the access point's first. The edge is the node's link to the box it
 * hangs from; on an upstream node that box is its client in the network, so the node itself is the access point.
 */
internal fun signalsAt(n: MapNode, map: NetworkMap): List<Pair<String, Int>> {
    val l = n.link ?: return emptyList()
    // A unit at the top: its router is out of sight.
    val above = n.parentKey?.takeIf { it != NetworkMap.INTERNET }?.let { map[it]?.name } ?: if (n.upstream) null else n.through
    val other = above ?: "its router"
    val (ap, remote) = if (n.upstream) n.name to other else other to n.name
    return listOfNotNull(l.routerRssi?.let { ap to it }, l.clientRssi?.let { remote to it })
}

/** "HaLow link to a": [cl] as [key]'s end says it. */
internal fun crossTitle(cl: CrossLink, key: String, map: NetworkMap): String {
    val other = map[if (cl.childKey == key) cl.parentKey else cl.childKey]?.name ?: "another unit"
    return "${cl.conn?.let { "${it.label} link" } ?: "Link"} to $other"
}

/** [cl]'s signal by who hears it, the access point's (the parent's) first, as [signalsAt]. */
internal fun crossSignals(cl: CrossLink, map: NetworkMap): List<Pair<String, Int>> {
    val l = cl.link ?: return emptyList()
    return listOfNotNull(
        l.routerRssi?.let { (map[cl.parentKey]?.name ?: "its router") to it },
        l.clientRssi?.let { (map[cl.childKey]?.name ?: "the remote") to it },
    )
}

/**
 * The cross link whose values go on [key]'s box (its remote end's): only one whose line is drawn. Without the line
 * nothing on the map says which link they are; the box's details and the list name the other end.
 */
internal fun boxCross(key: String, map: NetworkMap, layout: MapLayout): CrossLink? =
    map.crossLinks.firstOrNull { it.childKey == key }?.takeIf { layout.lines.any { l -> l.cross && l.key == key } }

/** A cross link on a list row: its title ("HaLow to a"), and its values ("-61/-58 dBm · 4 ms", none if nothing is known). */
internal fun crossRow(cl: CrossLink, key: String, map: NetworkMap): Pair<String, List<Part>> =
    crossTitle(cl, key, map).replaceFirst(" link to ", " to ") to cl.link?.let { linkParts(it, twoSided = true) }.orEmpty()

/**
 * What the link values on [map] say, for under the map and above the list: the signal pair's order (with "–" for an
 * end that didn't report), and the ping. Only what the map shows.
 */
internal fun linkLegend(map: NetworkMap): List<String> {
    // The two-sided ones: between routers (an end device's single reading is its access point's).
    val pairs = map.nodes.filter { it.isRouter }.mapNotNull { it.link } + map.crossLinks.mapNotNull { it.link }
    val links = map.nodes.mapNotNull { it.link } + map.crossLinks.mapNotNull { it.link }
    return buildList {
        val signal = pairs.filter { it.routerRssi != null || it.clientRssi != null }
        if (signal.isNotEmpty()) add(
            "-61/-58 dBm: the signal at the remote end / at its access point" +
                if (signal.any { it.routerRssi == null || it.clientRssi == null }) " (–: that end doesn't report it)" else "",
        )
        if (links.any { it.rttMs != null || it.lossPct != null }) add("4 ms · 20%: ping time and loss")
    }
}

internal fun signalText(rssi: Int): String = "$rssi dBm · ${signalLabel(signalLevel(rssi))}"

/** "144 Mb/s down · 87 Mb/s up" (the PHY rate of the last frame each way, down = from the access point). */
internal fun rateText(l: LinkStatus): String? =
    listOfNotNull(l.downKbps?.let { "${formatLinkRate(it)} Mb/s down" }, l.upKbps?.let { "${formatLinkRate(it)} Mb/s up" })
        .joinToString(" · ").ifEmpty { null }

/** The quality colours, readable on the map's background in light and dark themes. */
@Composable
private fun qualityPalette(): Map<Quality, Color> {
    val dark = MaterialTheme.colorScheme.surface.luminance() < 0.5f
    return mapOf(
        Quality.GOOD to if (dark) Color(0xFF3FB950) else Color(0xFF1A7F37),
        Quality.FAIR to if (dark) Color(0xFFD29922) else Color(0xFF9A6700),
        Quality.POOR to if (dark) Color(0xFFF85149) else Color(0xFFCF222E),
        Quality.NONE to MaterialTheme.colorScheme.outline,
    )
}

/** [parts] with their quality colours; plain parts in the text's own colour. */
private fun styled(parts: List<Part>, palette: Map<Quality, Color>): AnnotatedString = buildAnnotatedString {
    parts.forEach { p ->
        val c = p.q?.let { palette[it] }
        if (c == null) append(p.text) else withStyle(SpanStyle(color = c)) { append(p.text) }
    }
}
