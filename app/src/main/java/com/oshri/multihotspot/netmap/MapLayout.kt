package com.oshri.multihotspot.netmap

/*
 * Where each box of the network map goes, in dp: HaLowRouter's map layout (topo() in its web UI). Routers (the phone,
 * HaLowRouter units) form a tree, Internet on top, each in a column slot of its own; a router's end devices hang in a
 * column under it, on a bus line to its left, in the slot before its child routers.
 */

data class MapPoint(val x: Float, val y: Float)

/**
 * A connector: a polyline, in a node's connection colour ([MapColor.Muted] for the device bus). [key]: the node whose
 * edge to its parent it is (the screen draws it dashed while that link's pings get no reply); null for the device bus.
 * [cross]: the line is [key]'s [CrossLink] instead, joining two boxes of one row just below them.
 */
data class MapLine(val points: List<MapPoint>, val color: MapColor, val thick: Boolean = false, val key: String? = null, val cross: Boolean = false)

/**
 * The line into child [key] (a router, or a device with no unit at the top): its connection's name ([text], may be
 * empty) is written right of the line, ending at [at] (bottom left); a router's link status ([MapNode.link]) left of
 * it, in up to two lines ending at the same height (an end device has it on its box). The link's values change every
 * few seconds, so they aren't part of the layout: the screen reads them from the map.
 */
data class MapLabel(val text: String, val at: MapPoint, val color: MapColor, val key: String)

class MapLayout(
    val width: Float,
    val height: Float,
    /** Top-left corner of each node's box, by key. */
    val boxes: Map<String, MapPoint>,
    val lines: List<MapLine>,
    val labels: List<MapLabel>,
    /** Node keys in map order: the order the list follows by default. */
    val order: List<String>,
) {
    fun center(key: String): MapPoint? = boxes[key]?.let { MapPoint(it.x + BOX_W / 2, it.y + BOX_H / 2) }

    companion object {
        const val BOX_W = 148f
        /** Four lines: name, address, connection, and for an end device its link (signal, ping). */
        const val BOX_H = 64f
        /** A column slot: a box and the bus line beside it. */
        const val SLOT = BOX_W + 18f
        /** From one router level to the next: the line into a router has two lines of text beside it. */
        const val LEVEL = 128f
        /** From one end device to the next in a column. */
        const val ROW = BOX_H + 8f
        const val PAD = 8f
        /** A line of label text (10 sp, unscaled in the diagram). */
        const val LABEL_LINE = 12f
        /**
         * The widest a connection's name gets right of its line: up to the next slot's bus line, which can run past
         * at that height (a device column of a later branch), less a gap.
         */
        const val LABEL_W = SLOT / 2 - 10
        /** The widest a link's status gets left of its line: up to the previous slot's device boxes, less a gap. */
        const val LINK_W = SLOT / 2 - 12
        /** From the line to the link's status (its right edge). */
        const val LINK_GAP = 5f
        /** From a router's box down to the bus line its end devices hang from. */
        const val BUS_DROP = 9f
        /** From a row's boxes down to the first cross line below them. */
        const val CROSS_DROP = 3f
        /** From one cross line to the next below it (each in a lane of its own, all above the device bus). */
        const val CROSS_LANE = 3f
        /** How many cross lines fit one above another below a row, above the device bus with a lane's gap. */
        val CROSS_LANES = ((BUS_DROP - CROSS_LANE - CROSS_DROP) / CROSS_LANE).toInt() + 1
    }
}

/**
 * What [layoutMap] reads of a map: two maps with equal keys lay out the same. Not the nodes' link status, signal or
 * last seen, which change every few seconds: the screen keeps its layout through those.
 */
fun layoutKey(map: NetworkMap): List<Any?> =
    map.nodes.map { listOf(it.key, it.kind, it.parentKey, it.connLabel, it.color) } + map.crossLinks.map { listOf(it.childKey, it.parentKey, it.color) }

fun layoutMap(map: NetworkMap): MapLayout {
    val W = MapLayout.BOX_W
    val H = MapLayout.BOX_H
    val sw = MapLayout.SLOT
    val lv = MapLayout.LEVEL
    val dh = MapLayout.ROW
    val p = MapLayout.PAD
    val mid = lv - (lv - H) / 2
    val bus = MapLayout.BUS_DROP

    val boxes = LinkedHashMap<String, MapPoint>()
    val lines = mutableListOf<MapLine>()
    val labels = mutableListOf<MapLabel>()
    val order = mutableListOf<String>()
    val done = mutableSetOf<String>()
    var maxY = 0f

    fun box(key: String, cx: Float, y: Float) {
        boxes[key] = MapPoint(cx - W / 2, y)
        maxY = maxOf(maxY, y + H)
    }

    /** Lays [n] and its subtree out from slot [x0] at depth [d]; its width in slots and its centre. */
    fun lay(n: MapNode, x0: Int, d: Int): Pair<Int, Float> {
        done += n.key
        order += n.key
        val y = p + d * lv
        val ch = map.children(n.key)
        val devices = ch.filter { it.kind == MapKind.DEVICE }
        val routers = ch.filter { it.kind != MapKind.DEVICE && it.key !in done }
        devices.forEach { order += it.key; done += it.key }
        var x = x0 + if (devices.isNotEmpty()) 1 else 0
        val placed = routers.map { c ->
            val (w, ccx) = lay(c, x, d + 1)
            x += w
            c to ccx
        }
        val c0 = (x0 + 0.5f) * sw
        val cx = if (placed.isNotEmpty()) ((if (devices.isNotEmpty()) c0 else placed.first().second) + placed.last().second) / 2 else c0
        box(n.key, cx, y)
        placed.forEach { (c, ccx) ->
            lines += MapLine(listOf(MapPoint(cx, y + H), MapPoint(cx, y + mid), MapPoint(ccx, y + mid), MapPoint(ccx, y + lv)), c.color, key = c.key)
            labels += MapLabel(c.connLabel, MapPoint(ccx + 5, y + lv - 4), c.color, c.key)
        }
        if (devices.isNotEmpty()) {
            val bx = c0 - W / 2 - 9
            lines += MapLine(
                listOf(MapPoint(cx, y + H), MapPoint(cx, y + H + bus), MapPoint(bx, y + H + bus), MapPoint(bx, y + lv + (devices.size - 1) * dh + H / 2)),
                MapColor.Muted,
            )
            devices.forEachIndexed { i, c ->
                val yy = y + lv + i * dh
                lines += MapLine(listOf(MapPoint(bx, yy + H / 2), MapPoint(c0 - W / 2, yy + H / 2)), c.color, thick = true, key = c.key)
                box(c.key, c0, yy)
            }
        }
        return maxOf(1, x - x0) to cx
    }

    var x = 0
    val inet = map[NetworkMap.INTERNET]
    if (inet != null) {
        done += inet.key
        order += inet.key
        val roots = map.children(inet.key).map { r ->
            val (w, cx) = if (r.kind == MapKind.DEVICE) {
                // A device with no known unit: a box of its own at the top level.
                done += r.key; order += r.key
                box(r.key, (x + 0.5f) * sw, p + lv)
                1 to (x + 0.5f) * sw
            } else lay(r, x, 1)
            x += w
            r to cx
        }
        // Anything not reached from Internet (a loop in the parent links) still gets a place.
        map.nodes.filter { it.key !in done && it.kind != MapKind.DEVICE }.forEach { n -> x += lay(n, x, 1).first }
        if (roots.isNotEmpty()) {
            val cx = (roots.first().second + roots.last().second) / 2
            box(inet.key, cx, p)
            roots.forEach { (r, rcx) ->
                lines += MapLine(listOf(MapPoint(cx, p + H), MapPoint(cx, p + mid), MapPoint(rcx, p + mid), MapPoint(rcx, p + lv)), r.color, key = r.key)
                labels += MapLabel(r.connLabel, MapPoint(rcx + 5, p + lv - 4), r.color, r.key)
            }
        } else box(inet.key, 0.5f * sw, p)
    }
    // Links between boxes of one row the tree doesn't join (two RC32s on the phone's USB, one the other's client):
    // just below the boxes, from near the right corner of the left one to near the left corner of the right one. Each
    // gets a lane of its own, the shortest nearest the boxes, all above the device bus; a lane further down reaches a
    // little further into both boxes, so its ends stay clear of the lines above it. That stays clear of every box and
    // text: a row's texts are above its boxes, and an end device column has a gap there. Not drawn (the boxes' details
    // and the list say it): boxes in different rows, a link with another box between its ends (it would run under
    // that box and look joined to it), and one with no lane left.
    class Cross(val key: String, val color: MapColor, val y: Float, val x1: Float, val x2: Float)
    val cross = map.crossLinks.mapNotNull { cl ->
        val a = boxes[cl.childKey] ?: return@mapNotNull null
        val b = boxes[cl.parentKey] ?: return@mapNotNull null
        if (a.y != b.y || a.x == b.x) return@mapNotNull null
        val (l, r) = if (a.x < b.x) a to b else b to a
        val x1 = l.x + W - 14
        val x2 = r.x + 14
        val between = boxes.any { (k, o) ->
            k != cl.childKey && k != cl.parentKey && o.x < x2 && o.x + W > x1 && o.y < a.y + H + bus && o.y + H > a.y
        }
        if (between) null else Cross(cl.childKey, cl.color, a.y + H, x1, x2)
    }
    cross.groupBy { it.y }.values.forEach { row ->
        val taken = mutableListOf<Triple<Int, Float, Float>>()
        row.sortedBy { it.x2 - it.x1 }.forEach { c ->
            fun span(i: Int) = (c.x1 - i * 2 * MapLayout.CROSS_LANE) to (c.x2 + i * 2 * MapLayout.CROSS_LANE)
            val lane = (0 until MapLayout.CROSS_LANES).firstOrNull { i ->
                val (x1, x2) = span(i)
                taken.none { (j, t1, t2) -> j == i && t1 <= x2 && x1 <= t2 }
            } ?: return@forEach
            val (x1, x2) = span(lane)
            taken += Triple(lane, x1, x2)
            val y = c.y + MapLayout.CROSS_DROP + lane * MapLayout.CROSS_LANE
            lines += MapLine(listOf(MapPoint(x1, c.y), MapPoint(x1, y), MapPoint(x2, y), MapPoint(x2, c.y)), c.color, key = c.key, cross = true)
        }
    }
    // Devices whose parent never got a place (shouldn't happen): listed, not drawn.
    map.nodes.forEach { if (it.key !in order) order += it.key }
    return MapLayout(maxOf(1, x) * sw, maxY + p, boxes, lines, labels, order)
}
