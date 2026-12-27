package com.oshri.multihotspot

import com.oshri.multihotspot.model.ExitStatus
import com.oshri.multihotspot.model.SubnetStatus
import com.oshri.multihotspot.model.TsNodeStatus
import com.oshri.multihotspot.ui.exitLine
import com.oshri.multihotspot.ui.subnetLine
import org.junit.Assert.assertEquals
import org.junit.Test

/** What the Status tab says about a network's own Tailscale instance. */
class TailscaleTextTest {
    private fun exit(active: Boolean, state: String, online: Boolean? = null, error: String? = null) =
        exitLine("Home", "nas", "segap-home", ExitStatus("g1", active, state, "100.99.0.1"), TsNodeStatus("g1", state, exitOnline = online, error = error))

    @Test fun anExitNetworkSaysWhereItsInternetGoes() {
        assertEquals("Home: internet via exit node nas" to true, exit(true, "Running", online = true))
        assertEquals("Home: internet via exit node nas" to true, exit(true, "Running"))
        // SegAP restarted the instance: closed for a moment, not on the normal internet.
        assertEquals("Home: reconnecting to exit node nas - no internet for a moment" to false, exit(true, "Starting", online = false))
        assertEquals("Home: reconnecting to exit node nas - no internet for a moment" to false, exit(true, "Running", online = false))
        assertEquals("Home: exit node nas unreachable - normal internet for now" to false, exit(false, "Running", online = false))
        assertEquals("Home: Tailscale sign-in needed (edit the network) - normal internet for now" to false, exit(false, "NeedsLogin"))
        assertEquals("Home: approve segap-home in the Tailscale admin console - normal internet for now" to false, exit(false, "NeedsMachineAuth"))
        assertEquals("Home: connecting to Tailscale - normal internet for now" to false, exit(false, "down"))
        assertEquals(
            "Home: Tailscale can't start: This phone's firewall lacks a function Tailscale needs (mangle) - normal internet for now" to false,
            exit(false, "down", error = "This phone's firewall lacks a function Tailscale needs (mangle)"),
        )
    }

    @Test fun aSharedNetworkSaysWhetherItIsShared() {
        fun line(approved: Boolean, state: String, error: String? = null) =
            subnetLine("Home", null, SubnetStatus("g1", "10.192.24.0/24", approved, state), TsNodeStatus("g1", state, error = error))
        assertEquals("Home: shared with your tailnet (10.192.24.0/24)" to true, line(true, "Running"))
        assertEquals("Home: approve 10.192.24.0/24 for its device in the Tailscale admin console" to false, line(false, "Running"))
        assertEquals("Home: connecting to Tailscale to share 10.192.24.0/24" to false, line(false, "down"))
        assertEquals("Home: not shared, Tailscale can't start: no tun" to false, line(false, "down", "no tun"))
    }
}
