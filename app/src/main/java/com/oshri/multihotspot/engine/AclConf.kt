package com.oshri.multihotspot.engine

import com.oshri.multihotspot.model.AclAction
import com.oshri.multihotspot.model.AclRules
import com.oshri.multihotspot.model.AclSelector
import com.oshri.multihotspot.model.AclSelector.Kind
import com.oshri.multihotspot.model.HotspotConfig
import com.oshri.multihotspot.model.Ipv4
import com.oshri.multihotspot.model.Mac

/**
 * The phone's share of the access policy ([HotspotConfig.acl]) as the root engine's acl.conf ("mh_engine.sh acl"),
 * resolved as far as the app can: each rule becomes one line per source, destination and protocol, with the
 * networks' subnets, a client's MAC and fixed IP, and a link's subnets. The engine adds what only it knows (a
 * client's current lease, a link's interface and leased subnet, a shared network's Tailscale node) and builds the
 * firewall chains from it (mh_ACL, mh_ACLIN, mu_ACL, mu_ACLIN). What this phone can't enforce is left out and
 * reported ([Compiled.skipped]).
 *
 * acl.conf, one record per line, fields space-separated:
 *
 *     REV <rev>
 *     R <rule id> <allow|deny> <any|tcp|udp|icmp> <ports csv|-> <source> <destination>
 *
 * An end is one word, its parts comma-separated (a link's subnets '+'-separated; "-" = none):
 *
 *     group,<id>,<subnet>                       a network (its devices on the access point)
 *     client,<id>,<subnet>,<mac>,<fixed ip|->   one device of that network
 *     link,<id>,<subnet>+<subnet>...            a USB link: its own subnet ("@<id>": an RC32-router link's lease)
 *                                               and the networks behind its board
 *     linknet,<id>,<cidr>                       one network behind that link's board
 *     self | internet | tailnet,<cidr> | addr,<cidr>
 */
object AclConf {

    data class Compiled(
        /** acl.conf, or null when there is no share (no rules): the engine then has none. */
        val text: String?,
        /** Rule lines in [text]. */
        val lines: Int,
        /** "<rule id>: <why>" for every part this phone can't enforce, in rule order, without repeats. */
        val skipped: List<String>,
    )

    /**
     * The config the engine's share is resolved against: the networks the hotspot runs ([applied] while it runs,
     * like the USB part: a network edited but not applied yet is still the old one on the air) with the saved
     * share and links (both apply live).
     */
    fun target(config: HotspotConfig, applied: HotspotConfig?, running: Boolean): HotspotConfig =
        (if (running && applied != null) applied else config).copy(acl = config.acl, usbLinks = config.usbLinks)

    /** One end: its kind, its acl.conf word and the id of its network or link. */
    private class End(val kind: Kind, val word: String, val id: String? = null)

    fun compile(c: HotspotConfig): Compiled {
        val acl = c.acl?.takeIf { it.rules.isNotEmpty() } ?: return Compiled(null, 0, emptyList())
        val skipped = LinkedHashSet<String>()
        var lines = 0
        val text = buildString {
            appendLine("REV ${acl.rev}")
            for (r in acl.rules) {
                fun skip(why: String) { skipped += "${r.id}: $why" }
                val srcs = r.src.mapNotNull { s -> end(c, s).getOrElse { skip(it.message ?: "can't be used here"); null } }
                val dsts = r.dst.mapNotNull { s -> end(c, s).getOrElse { skip(it.message ?: "can't be used here"); null } }
                val protos = if (r.proto == "tcp udp") listOf("tcp", "udp") else listOf(r.proto)
                val ports = r.ports.joinToString(",").ifEmpty { "-" }
                for (s in srcs) for (d in dsts) {
                    when (val why = pair(c, r.action, s, d)) {
                        null -> protos.forEach { p ->
                            appendLine("R ${r.id} ${r.action.word} $p $ports ${s.word} ${d.word}")
                            lines++
                        }
                        NOTHING_TO_DO -> {}
                        else -> skip(why)
                    }
                }
            }
        }
        return Compiled(text, lines, skipped.toList())
    }

    /** A pair needing no rule at all: a deny of something that can't happen here anyway. */
    private const val NOTHING_TO_DO = ""

    /** One selector as an acl.conf end, or why this phone can't use it. */
    private fun end(c: HotspotConfig, s: AclSelector): Result<End> {
        fun no(why: String) = Result.failure<End>(IllegalArgumentException(why))
        fun cidr(t: String) = if (Ipv4.parse(t) != null) "$t/32" else t
        return when (val k = s.kind) {
            Kind.GROUP, Kind.CLIENT -> {
                val id = s.group!!
                val g = c.group(id) ?: return no("no network $id on this phone")
                if (!g.enabled) return no("network ${g.name} ($id) is switched off")
                val net = g.networkCidr.ifEmpty { return no("network $id has no valid subnet") }
                if (k == Kind.GROUP) return Result.success(End(k, "group,$id,$net", id))
                val mac = s.mac!!
                val fixed = c.staticLeases.firstOrNull { it.groupId == id && Mac.normalize(it.mac) == mac }?.ip
                    ?.takeIf { Ipv4.parse(it) != null } ?: "-"
                Result.success(End(k, "client,$id,$net,$mac,$fixed", id))
            }
            Kind.LINK, Kind.LINK_NET -> {
                val id = s.link!!
                val l = c.usbLink(id) ?: return no("no USB link $id on this phone")
                if (!l.enabled) return no("USB link ${l.name} ($id) is switched off")
                if (k == Kind.LINK_NET) {
                    val n = s.cidr!!
                    if (AclRules.isIpv6(n)) return no("$n: IPv6 isn't filtered on this phone (its networks are IPv4 only)")
                    return Result.success(End(k, "linknet,$id,${cidr(n)}", id))
                }
                val own = if (l.isPhoneRouter) l.networkCidr.ifEmpty { return no("USB link $id has no valid subnet") } else "@$id"
                val nets = (listOf(own) + l.remoteSubnets.map { it.trim() }.filter { Ipv4.parseCidr(it) != null }).distinct()
                Result.success(End(k, "link,$id,${nets.joinToString("+")}", id))
            }
            Kind.SELF -> Result.success(End(k, "self"))
            Kind.INTERNET -> Result.success(End(k, "internet"))
            Kind.TAILNET, Kind.CIDR -> {
                val n = (if (k == Kind.TAILNET) s.tailnet else s.cidr)!!
                if (AclRules.isIpv6(n)) return no("$n: IPv6 isn't filtered on this phone (its networks are IPv4 only)")
                Result.success(End(k, (if (k == Kind.TAILNET) "tailnet," else "addr,") + cidr(n)))
            }
        }
    }

    private val ON_AP = setOf(Kind.GROUP, Kind.CLIENT)
    private val ON_LINK = setOf(Kind.LINK, Kind.LINK_NET)
    private val ELSEWHERE = setOf(Kind.INTERNET, Kind.TAILNET, Kind.CIDR)

    /**
     * null: the pair becomes rules; [NOTHING_TO_DO]: none are needed (a deny of a path this phone has no way for);
     * else why the phone can't enforce it. An allow this phone has no route for is reported, never half-made.
     */
    private fun pair(c: HotspotConfig, action: AclAction, s: End, d: End): String? {
        val allow = action == AclAction.ALLOW
        return when {
            s.kind == Kind.SELF -> "this phone can't be a source"
            s.kind == Kind.INTERNET -> "the internet can't be a source"
            s.kind in ELSEWHERE && d.kind in ELSEWHERE -> "neither end is on this phone"
            d.kind == Kind.SELF && s.kind !in ON_AP && s.kind !in ON_LINK ->
                "the phone filters connections to itself only from its own networks and USB links"
            s.kind in ON_AP && d.kind in ON_AP && s.id == d.id ->
                "source and destination are on the same network (${s.id}): devices see each other decides"
            s.kind in ON_LINK && d.kind in ON_LINK && s.id == d.id -> "source and destination are behind the same USB link (${s.id})"
            // From the tailnet only into a shared network, through its Tailscale node (ACCESS-POLICY.md "Phones").
            s.kind == Kind.TAILNET && d.kind in ON_LINK -> if (allow) "the tailnet can't reach USB links through this phone" else NOTHING_TO_DO
            s.kind == Kind.TAILNET && d.kind in ON_AP && c.group(d.id!!)?.shareSubnet != true ->
                if (allow) "network ${d.id} isn't shared with the tailnet" else NOTHING_TO_DO
            !allow -> null
            s.kind in ON_AP && d.kind == Kind.TAILNET && c.group(s.id!!)?.tailscale != true ->
                "network ${s.id} has no tailnet access on this phone (its Tailscale access is off)"
            s.kind in ON_LINK && (d.kind == Kind.INTERNET || d.kind == Kind.TAILNET) -> {
                val l = c.usbLink(s.id!!)!!
                when {
                    !l.isPhoneRouter -> "the side of an RC32-router link doesn't go out through this phone"
                    d.kind == Kind.INTERNET && !l.internet -> "USB link ${s.id} has no internet access"
                    d.kind == Kind.TAILNET && !l.tailscale -> "USB link ${s.id} has no tailnet access"
                    else -> null
                }
            }
            else -> null
        }
    }
}
