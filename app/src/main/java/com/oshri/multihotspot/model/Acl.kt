package com.oshri.multihotspot.model

/**
 * This phone's share of the fleet's access policy (server/ACCESS-POLICY.md, "The share's rules in full"): the rules
 * that start or end on this phone, already resolved by the server to the phone's own networks, links and clients, in
 * order. The first rule that matches a new connection decides; a connection no rule matches is decided by the
 * networks' own settings. Kept in the config under "acl" (set only by the management server: the app has no editor).
 */
data class Acl(
    /** The policy revision and a short hash of the share ("7.3f2a"); a number in older shares. */
    val rev: String,
    val rules: List<AclRule>,
    /** [rev] came as a JSON number: written back as one, so the config's revision stays what the server computed. */
    val revIsNumber: Boolean = false,
)

enum class AclAction(val word: String) { ALLOW("allow"), DENY("deny") }

data class AclRule(
    /** The policy rule's id, "#n" for its parts ("r1", "r1#2"). */
    val id: String,
    val action: AclAction,
    /** Any of these sources to any of [dst]. */
    val src: List<AclSelector>,
    val dst: List<AclSelector>,
    /** One of [AclRules.PROTOS]: "any", "tcp", "udp", "tcp udp" (both) or "icmp". */
    val proto: String = "any",
    /** Destination ports and ranges ("631", "8000-8100") for tcp/udp; empty = every port. */
    val ports: List<String> = emptyList(),
)

/**
 * One end of a rule. Exactly one kind: [group] (a network, or one client of it with [mac]; [ip] is the server's
 * idea of the client's address), [link] (a USB link and the networks behind its board, or one subnet behind it with
 * [cidr]), [self] (this phone), [internet], [tailnet] (a CIDR) or [cidr] alone (any other address).
 */
data class AclSelector(
    val group: String? = null,
    val mac: String? = null,
    val ip: String? = null,
    val link: String? = null,
    val cidr: String? = null,
    val self: Boolean = false,
    val internet: Boolean = false,
    val tailnet: String? = null,
) {
    enum class Kind { GROUP, CLIENT, LINK, LINK_NET, SELF, INTERNET, TAILNET, CIDR }

    val kind: Kind
        get() = when {
            group != null -> if (mac != null) Kind.CLIENT else Kind.GROUP
            link != null -> if (cidr != null) Kind.LINK_NET else Kind.LINK
            self -> Kind.SELF
            internet -> Kind.INTERNET
            tailnet != null -> Kind.TAILNET
            else -> Kind.CIDR
        }
}

/** Checks for the parts of a share (the config's reader refuses a share that fails them). */
object AclRules {
    val PROTOS = listOf("any", "tcp", "udp", "tcp udp", "icmp")
    private val ID = Regex("^[A-Za-z0-9_.:#-]{1,64}$")
    private val NET_ID = Regex("^[a-z0-9]{1,16}$")
    private val MAC = Regex("^([0-9a-f]{2}:){5}[0-9a-f]{2}$")
    private val PORT = Regex("^([0-9]{1,5})(-([0-9]{1,5}))?$")

    fun idOk(id: String) = ID.matches(id)

    fun netIdOk(id: String) = NET_ID.matches(id)

    fun macOk(mac: String) = MAC.matches(mac)

    /** "N" or "N-M", 1..65535, N <= M. */
    fun portOk(p: String): Boolean {
        val m = PORT.matchEntire(p) ?: return false
        val a = m.groupValues[1].toInt()
        val b = m.groupValues[3].takeIf { it.isNotEmpty() }?.toInt() ?: a
        return a in 1..65535 && b in 1..65535 && a <= b
    }

    /** An IPv4 address or CIDR ("100.101.1.7", "10.0.0.0/8"), or an IPv6 one (kept, but not filtered: see AclConf). */
    fun cidrOk(text: String): Boolean = Ipv4.parse(text) != null || Ipv4.parseCidr(text) != null || isIpv6(text)

    fun isIpv6(text: String): Boolean {
        val addr = text.substringBefore('/')
        val prefix = text.substringAfter('/', "128")
        return addr.contains(':') && addr.all { it.isDigit() || it in 'a'..'f' || it in 'A'..'F' || it == ':' || it == '.' } &&
            addr.length in 2..45 && prefix.isNotEmpty() && prefix.all { it.isDigit() } && prefix.length <= 3 && prefix.toInt() in 0..128
    }
}
