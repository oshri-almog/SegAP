package com.oshri.multihotspot.netmap

/*
 * How one edge of the network map is doing: its round trip, and the signal at each end. An edge belongs to its child
 * node ([MapNode.link]). Every value is optional: older engines and firmware don't measure them, and unknown is never
 * a failure.
 */

/** What the last ping over the edge got. */
enum class Reply {
    /** A reply came. */
    OK,

    /** No reply to any echo: not proof the link is down (many devices don't answer pings). */
    NO_REPLY,

    /** Not measured, or too long ago. */
    UNKNOWN,
}

data class LinkStatus(
    /** Average round trip of the last probe, ms (0 is valid). */
    val rttMs: Float? = null,
    /** Loss over the last probe(s), 0..100; 100 = no reply. */
    val lossPct: Int? = null,
    val reply: Reply = Reply.UNKNOWN,
    /**
     * dBm, how the router side of the link (the access point, the parent in the network) hears the other end. A
     * network role, not a map one: on an [MapNode.upstream] node the map parent is the network child, so this is the
     * signal at the node itself.
     */
    val routerRssi: Int? = null,
    /** dBm, how the station side (the remote, the child in the network) hears its router. */
    val clientRssi: Int? = null,
    /** PHY rate of the last frame router -> client / client -> router, kbit/s (the phone's hotspot clients). */
    val downKbps: Long? = null,
    val upKbps: Long? = null,
    /** Who measured the round trip: the phone's name (its own pings) or a HaLowRouter unit's. */
    val by: String? = null,
    /** Seconds since the round trip was measured; null = unknown. */
    val ageS: Long? = null,
) {
    /** Nothing at all is known about the edge. */
    val isEmpty: Boolean
        get() = rttMs == null && lossPct == null && reply == Reply.UNKNOWN && routerRssi == null && clientRssi == null &&
            downKbps == null && upKbps == null

    companion object {
        /** OK when a round trip is known and not everything was lost; NO_REPLY when everything was; else UNKNOWN. */
        fun replyOf(rttMs: Float?, lossPct: Int?): Reply = when {
            lossPct != null && lossPct >= 100 -> Reply.NO_REPLY
            rttMs != null -> Reply.OK
            else -> Reply.UNKNOWN
        }
    }
}
