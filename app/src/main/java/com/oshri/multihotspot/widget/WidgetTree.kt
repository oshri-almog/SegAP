package com.oshri.multihotspot.widget

import com.oshri.multihotspot.model.EngineState
import com.oshri.multihotspot.netmap.MapColor
import com.oshri.multihotspot.netmap.MapConn
import com.oshri.multihotspot.netmap.MapKind
import com.oshri.multihotspot.netmap.MapNode
import com.oshri.multihotspot.netmap.NetworkMap
import com.oshri.multihotspot.ui.Part
import com.oshri.multihotspot.ui.linkParts
import com.oshri.multihotspot.ui.plain
import com.oshri.multihotspot.ui.signalQuality

/*
 * The widget's device list: the network map's tree ([NetworkMap.build], so the widget and the map always agree) as
 * rows, depth first, with tree guides. Under the phone: each hotspot network with its devices, then each RC32 on USB
 * with the HaLowRouter units below it and each unit's devices; then the units no link leads to (at the top of the
 * map too). Pure: the widget only draws the rows (HotspotWidget, WidgetListService).
 */

internal enum class WidgetRowKind { PHONE, NETWORK, ROUTER, DEVICE, NOTE }

internal data class WidgetRow(
    /** Stable across refreshes: the map node's key, "net:<index>:<name>" for a hotspot network, "note:..." for a note. */
    val key: String,
    val kind: WidgetRowKind,
    /** 0 for a root (the phone, a unit no link leads to). */
    val depth: Int = 0,
    /**
     * The tree guide before the row, two cells for each level below the root: "│ " (that ancestor has more below
     * it) or "  " (it was the last), then "├─" (more siblings follow) or "└─" (the last one). Empty for a root.
     */
    val guide: String = "",
    val name: String,
    /** The address the phone reaches it at; "…" for a device without one yet; null for a row without any. */
    val ip: String? = null,
    /** Group rows: how many end devices are below it, at every level (null: none, or not a group row). */
    val count: Int? = null,
    /** Its link to the row it hangs from (signal, ping), as the map's list shows it; empty when nothing is known. */
    val hint: List<Part> = emptyList(),
    /** Something wrong with it ("Waiting for the RC32"): shown instead of the hint. */
    val note: String? = null,
    /** Its connection's colour, as on the map (a hotspot network's, a USB link's, the HaLow side's by connection). */
    val color: MapColor = MapColor.Muted,
    /** False: the HaLow side last saw it a while ago (dimmed, as on the map). */
    val active: Boolean = true,
) {
    /** The phone, a hotspot network or a router (RC32, HaLowRouter unit): drawn apart from the devices. */
    val isGroup: Boolean get() = kind == WidgetRowKind.PHONE || kind == WidgetRowKind.NETWORK || kind == WidgetRowKind.ROUTER

    val hintText: String get() = plain(hint)
}

/** A row and what hangs below it, before it has its place (depth, guide). */
private class Item(val row: WidgetRow, val children: List<Item>)

/** The end devices in [items] and below them, at every level. */
private fun devicesIn(items: List<Item>): Int = items.sumOf { (if (it.row.kind == WidgetRowKind.DEVICE) 1 else 0) + devicesIn(it.children) }

internal const val NO_DEVICES = "No devices connected"

/**
 * [map] as the widget's rows; [hotspotRunning]: a running hotspot without devices says so under the phone. Empty when
 * there is nothing below the phone (the widget then shows [widgetEmptyText]).
 */
internal fun widgetRows(map: NetworkMap, hotspotRunning: Boolean): List<WidgetRow> {
    val seen = mutableSetOf<String>()

    /** A node's children as the map lays them out: its end devices, then the routers below it. */
    fun childrenOf(key: String): List<MapNode> {
        val kids = map.children(key).filter { it.key !in seen }
        return kids.filter { it.kind == MapKind.DEVICE } + kids.filter { it.kind != MapKind.DEVICE }
    }

    fun item(n: MapNode): Item {
        seen += n.key
        val children = childrenOf(n.key).map { item(it) }
        val kind = if (n.kind == MapKind.DEVICE) WidgetRowKind.DEVICE else WidgetRowKind.ROUTER
        val row = WidgetRow(
            key = n.key, kind = kind, name = n.name,
            ip = n.ip ?: if (kind == WidgetRowKind.DEVICE) "…" else null,
            count = if (kind == WidgetRowKind.ROUTER) devicesIn(children).takeIf { it > 0 } else null,
            hint = hintOf(n), note = n.note, color = n.color, active = n.active,
        )
        return Item(row, children)
    }

    fun phone(p: MapNode): Item {
        seen += p.key
        val kids = childrenOf(p.key)
        // The hotspot's devices hang right under the phone on the map (their network is their colour and label):
        // here each network gets a row of its own, in the config's order, its devices below it.
        val hotspot = kids.filter { it.kind == MapKind.DEVICE && it.conn == MapConn.HOTSPOT }
        val networks = hotspot.groupBy { it.color to (it.connDetail ?: "Hotspot") }.entries
            .sortedBy { (k, _) -> (k.first as? MapColor.Group)?.index ?: Int.MAX_VALUE }
            .map { (k, devices) ->
                val (color, name) = k
                val index = (color as? MapColor.Group)?.index ?: -1
                Item(
                    WidgetRow(key = "net:$index:$name", kind = WidgetRowKind.NETWORK, name = name, count = devices.size, color = color),
                    devices.map { item(it) },
                )
            }
        val note = if (hotspotRunning && hotspot.isEmpty()) listOf(Item(WidgetRow(key = "note:hotspot", kind = WidgetRowKind.NOTE, name = NO_DEVICES), emptyList())) else emptyList()
        val rest = kids.filter { it.key !in seen }.map { item(it) }
        val children = note + networks + rest
        return Item(WidgetRow(key = p.key, kind = WidgetRowKind.PHONE, name = p.name, count = devicesIn(children).takeIf { it > 0 }), children)
    }

    seen += NetworkMap.INTERNET
    val roots = childrenOf(NetworkMap.INTERNET).sortedBy { it.kind != MapKind.PHONE }.map { if (it.kind == MapKind.PHONE) phone(it) else item(it) }
    // Nothing but the phone (and the note that the hotspot has no devices): the widget says so on its own.
    if (roots.all { r -> r.row.kind == WidgetRowKind.PHONE && r.children.all { it.row.kind == WidgetRowKind.NOTE } }) return emptyList()

    val out = mutableListOf<WidgetRow>()
    fun place(it: Item, depth: Int, lead: String, last: Boolean) {
        out += it.row.copy(depth = depth, guide = if (depth == 0) "" else lead + if (last) "└─" else "├─")
        val next = if (depth == 0) "" else lead + if (last) "  " else "│ "
        it.children.forEachIndexed { i, c -> place(c, depth + 1, next, i == it.children.lastIndex) }
    }
    roots.forEach { place(it, 0, "", true) }
    return out
}

/**
 * A node's link as the map's list shows it: the signal (at each end between routers) and the ping, or the signal
 * alone; an upstream unit (its own HaLow router, hanging below it on the map) says so first.
 */
private fun hintOf(n: MapNode): List<Part> {
    val link = n.link?.let { linkParts(it, twoSided = n.isRouter) }.orEmpty()
        .ifEmpty { n.rssi?.let { listOf(Part("$it dBm", signalQuality(it))) }.orEmpty() }
    if (!n.upstream) return link
    return listOf(Part("upstream")) + if (link.isEmpty()) emptyList() else listOf(Part(" · ")) + link
}

/** What the list says when it has no rows: as the widget always said it. */
internal fun widgetEmptyText(state: EngineState, busy: Boolean, reasonKnown: Boolean): String = when {
    state == EngineState.RUNNING -> NO_DEVICES
    busy || state == EngineState.STARTING || (state == EngineState.UNKNOWN && reasonKnown) -> "No devices"
    else -> "Hotspot off"
}

/** Redraw the list at most this often when only its link hints changed (they move with every poll). */
internal const val HINTS_EVERY_MS = 15_000L

/**
 * Whether the list must be sent to the launcher again: its rows changed, and when only their link hints did (a signal
 * or a ping moved), not within [HINTS_EVERY_MS] of the last time ([sinceLastMs]).
 */
internal fun listRedrawDue(rows: List<WidgetRow>, shown: List<WidgetRow>?, sinceLastMs: Long): Boolean {
    if (rows == shown) return false
    if (shown == null || rows.size != shown.size) return true
    val sameShape = rows.zip(shown).all { (a, b) -> a.copy(hint = emptyList()) == b.copy(hint = emptyList()) }
    return !sameShape || sinceLastMs >= HINTS_EVERY_MS
}
