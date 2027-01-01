package com.oshri.multihotspot.ui

import com.oshri.multihotspot.model.ExitStatus
import com.oshri.multihotspot.model.SubnetStatus
import com.oshri.multihotspot.model.TsNodeStatus

/*
 * What the Status tab says about a network's own Tailscale instance, as plain functions (no Compose), so it can be
 * tested on the JVM. Each gives the line and whether all is well.
 */

/** A network with an exit node. [name]: the network's, [node]: the exit node's, [host]: the instance's device name. */
fun exitLine(name: String, node: String, host: String?, e: ExitStatus, n: TsNodeStatus?): Pair<String, Boolean> = when {
    // SegAP restarted the instance (this device's own connection changed): the network waits for it, half a minute at most.
    e.active && (e.backendState != "Running" || n?.exitOnline == false) -> "$name: reconnecting to exit node $node - no internet for a moment" to false
    e.active -> "$name: internet via exit node $node" to true
    e.backendState == "NeedsLogin" -> "$name: Tailscale sign-in needed (edit the network) - normal internet for now" to false
    e.backendState == "NeedsMachineAuth" ->
        "$name: approve ${host ?: "its device"} in the Tailscale admin console - normal internet for now" to false
    e.backendState == "Running" -> "$name: exit node $node unreachable - normal internet for now" to false
    n?.error != null -> "$name: Tailscale can't start: ${n.error} - normal internet for now" to false
    else -> "$name: connecting to Tailscale - normal internet for now" to false
}

/** A network shared with the tailnet. */
fun subnetLine(name: String, host: String?, sn: SubnetStatus, n: TsNodeStatus?): Pair<String, Boolean> = when {
    sn.approved -> "$name: shared with your tailnet (${sn.subnet})" to true
    sn.backendState == "NeedsLogin" -> "$name: Tailscale sign-in needed to share ${sn.subnet} (edit the network)" to false
    sn.backendState == "NeedsMachineAuth" ->
        "$name: approve ${host ?: "its device"} in the Tailscale admin console to share ${sn.subnet}" to false
    sn.backendState == "Running" -> "$name: approve ${sn.subnet} for ${host ?: "its device"} in the Tailscale admin console" to false
    n?.error != null -> "$name: not shared, Tailscale can't start: ${n.error}" to false
    else -> "$name: connecting to Tailscale to share ${sn.subnet}" to false
}
