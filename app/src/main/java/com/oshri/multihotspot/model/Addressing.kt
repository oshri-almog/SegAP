package com.oshri.multihotspot.model

/**
 * The management server's address plan for this phone (server/ADDRESS-PLAN.md): a block of the fleet's pool
 * ([block], a /21 of 10.192.0.0/12 by default) that every SegAP network of this phone takes its subnet from, one
 * [prefix]-sized subnet each, so no two networks in the fleet share one. Kept in the config under "addressing", set
 * only by the server (which also renumbers the existing networks); the app uses it for the networks it creates
 * ([suggestNewGroup]).
 */
data class Addressing(
    val managed: Boolean,
    /** "10.192.8.0/21". */
    val block: String,
    val prefix: Int = 24,
) {
    /** The block's subnets in order, (network address, prefix); none when the block isn't usable. */
    fun subnets(): Sequence<Pair<Long, Int>> {
        val (ip, p) = Ipv4.parseCidr(block) ?: return emptySequence()
        if (!usable(p, prefix)) return emptySequence()
        val net = Ipv4.network(ip, p)
        val size = 1L shl (32 - prefix)
        return (0 until (1L shl (prefix - p))).asSequence().map { (net + it * size) to prefix }
    }

    companion object {
        /** A block of /8 to /24 holding subnets of /16 to /24 (gateway .1 and DHCP .100-.200 always fit). */
        fun usable(blockPrefix: Int, prefix: Int) = blockPrefix in 8..24 && prefix in maxOf(16, blockPrefix)..24
    }
}
