/*
 * mhwl - radio helper for the SegAP engine: per-station stats, interface type, access point state, transmit power.
 *
 * Two kinds of driver:
 *  - Broadcom (bcmdhd, e.g. the S10). hostapd's STA command reports signal=0 and byte counters of 0 on this driver in
 *    AP mode, but the firmware keeps a "sta_info" record per associated station. This asks for it with the same private
 *    ioctl Broadcom's `wl sta_info <mac>` uses (SIOCDEVPRIVATE + wl_ioctl_t, WLC_GET_VAR).
 *  - every other one (USB adapters, other phones' and car units' chips): nl80211 only. The private ioctls mean something
 *    else there, so they are never sent to an interface that isn't known to be Broadcom's (see is_broadcom).
 * Needs root.
 *
 * usage: mhwl <iface> <mac> [<mac>...]     one line per station:
 *          STA <mac> <rssi_dbm|-> <tx_bytes> <rx_bytes> <tx_rate_kbps> <rx_rate_kbps> <idle_s>
 *          ERR <mac> <reason>
 *        (tx = phone -> device, i.e. the device's download; rx = device -> phone, its upload)
 *        mhwl -t <iface>                       interface type (nl80211): "station", "ap" or the number
 *        mhwl -t <iface> station|ap            set it - hostapd on wlan0 leaves it "ap" when it exits, and the
 *                                              phone's Wi-Fi then can't connect until it is set back
 *        mhwl -k <iface>                       the driver's kind: "broadcom", or "generic <driver|->"
 *        mhwl -a <iface>                       "AP <0|1> HT <0xhhhh|->": the radio has an access point mode, and its
 *                                              2.4 GHz HT capabilities
 *        mhwl -u <iface>                       "up" or "down": an access point runs on it (its network name is set;
 *                                              some drivers raise the link only once a device joins)
 *        mhwl -c <iface>                       "CHAN <mhz|-> <20|40|80|160|->": the channel in use
 *        mhwl -p <iface>                       "TXPOWER <dbm|->": the transmit power in use
 *        mhwl -p <iface> auto|<dbm>            no limit | at most that
 *     Broadcom only:
 *        mhwl -x <iface> <mac>                 hex dump of the raw record (layout debugging)
 *        mhwl -g <iface> <iovar>               integer firmware variable, e.g. qtxpower (quarter dBm), chanspec
 *        mhwl -s <iface> <iovar> <value>       set it (the engine's transmit power limit uses qtxpower)
 */
#include <errno.h>
#include <net/if.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include <linux/sockios.h>
#include <linux/netlink.h>
#include <linux/genetlink.h>
#include <linux/nl80211.h>

#define WLC_GET_VAR 262
#define WLC_SET_VAR 263
#define BUF_LEN 1536

/* Layout the bcmdhd ioctl entry copies from user space: wl_ioctl_t followed by a 4-byte "driver"
 * field (0 = firmware/wl ioctl, DHD_IOCTL_MAGIC = dhd ioctl). Natural alignment, 64-bit pointer. */
struct wl_ioctl_req {
    uint32_t cmd;
    void *buf;
    uint32_t len;
    uint8_t set;
    uint32_t used;
    uint32_t needed;
    uint32_t driver;
};

/* Offsets into sta_info_t (versions 4 and later share this prefix). */
#define OFF_VER         0   /* uint16 */
#define OFF_LEN         2   /* uint16 */
#define OFF_IDLE        12  /* uint32, seconds since last data frame from the station */
#define OFF_EA          16  /* struct ether_addr */
#define OFF_TX_RATE     68  /* uint32 kbps, last tx frame */
#define OFF_RX_RATE     72  /* uint32 kbps, last rx frame */
#define OFF_TX_TOT_B    96  /* uint64 */
#define OFF_RX_TOT_B    104 /* uint64 */
#define OFF_RSSI        144 /* int8[4], average rssi per antenna */
#define OFF_LAST_RSSI   168 /* int8[4], rssi of last received data frame per antenna */
#define MIN_LEN         172

static int parse_mac(const char *s, uint8_t m[6]) {
    unsigned v[6];
    if (sscanf(s, "%x:%x:%x:%x:%x:%x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) != 6) return -1;
    for (int i = 0; i < 6; i++) {
        if (v[i] > 255) return -1;
        m[i] = (uint8_t)v[i];
    }
    return 0;
}

static int sta_info(int fd, const char *ifname, const uint8_t mac[6], uint8_t *buf) {
    static const char name[] = "sta_info";
    memset(buf, 0, BUF_LEN);
    memcpy(buf, name, sizeof(name));
    memcpy(buf + sizeof(name), mac, 6);

    struct wl_ioctl_req ioc;
    memset(&ioc, 0, sizeof(ioc));
    ioc.cmd = WLC_GET_VAR;
    ioc.buf = buf;
    ioc.len = BUF_LEN;

    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, ifname, IFNAMSIZ - 1);
    ifr.ifr_data = (char *)&ioc;
    return ioctl(fd, SIOCDEVPRIVATE, &ifr);
}

static uint16_t u16(const uint8_t *p) { return (uint16_t)(p[0] | p[1] << 8); }
static uint32_t u32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static uint64_t u64(const uint8_t *p) { return (uint64_t)u32(p) | (uint64_t)u32(p + 4) << 32; }

/* Average of the antennas that report a plausible value (0 = antenna unused). */
static int avg_rssi(const uint8_t *p) {
    int sum = 0, n = 0;
    for (int i = 0; i < 4; i++) {
        int v = (int8_t)p[i];
        if (v < 0 && v > -110) { sum += v; n++; }
    }
    return n ? sum / n : 0;
}

/* Integer firmware variable ("iovar"), as `wl <name>` / `wl <name> <value>` would read or set it. */
static int iovar_int(int fd, const char *ifname, const char *name, int set, int32_t *val) {
    static uint8_t buf[BUF_LEN];
    size_t n = strlen(name) + 1;
    if (n + 4 > BUF_LEN) return -1;
    memset(buf, 0, BUF_LEN);
    memcpy(buf, name, n);
    if (set) memcpy(buf + n, val, 4);

    struct wl_ioctl_req ioc;
    memset(&ioc, 0, sizeof(ioc));
    ioc.cmd = set ? WLC_SET_VAR : WLC_GET_VAR;
    ioc.buf = buf;
    ioc.len = set ? (uint32_t)(n + 4) : BUF_LEN;
    ioc.set = (uint8_t)set;

    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, ifname, IFNAMSIZ - 1);
    ifr.ifr_data = (char *)&ioc;
    if (ioctl(fd, SIOCDEVPRIVATE, &ifr) != 0) return -1;
    if (!set) memcpy(val, buf, 4);
    return 0;
}

/* ---- which driver ---- */

/* The kernel driver behind an interface, from sysfs: its device's, else its radio's. 0 = none is named. */
static int driver_name(const char *ifname, char *out, size_t size) {
    static const char *const paths[] = { "/sys/class/net/%s/device/driver", "/sys/class/net/%s/phy80211/device/driver" };
    out[0] = 0;
    if (strlen(ifname) >= IFNAMSIZ || strchr(ifname, '/')) return 0;
    for (size_t i = 0; i < sizeof(paths) / sizeof(paths[0]); i++) {
        char path[128], link[512];
        snprintf(path, sizeof(path), paths[i], ifname);
        ssize_t n = readlink(path, link, sizeof(link) - 1);
        if (n <= 0) continue;
        link[n] = 0;
        const char *base = strrchr(link, '/');
        snprintf(out, size, "%s", base ? base + 1 : link);
        return 1;
    }
    return 0;
}

/* Broadcom's bcmdhd, the only driver the private ioctls may go to. Its device's driver says so (PCIe "pcieh", SDIO
 * "bcmsdh_sdmmc", or a name with dhd). Samsung builds it into the kernel without a parent device: then no driver is
 * named at all, its radio is a virtual device and the kernel has the dhd module. Any other driver, a USB adapter's
 * included, has a parent device with a driver. (Not brcmfmac: it has no such ioctls.) */
static int is_broadcom(const char *ifname) {
    char drv[64], path[128], phy[512];
    if (driver_name(ifname, drv, sizeof(drv)))
        return strstr(drv, "dhd") != NULL || strstr(drv, "bcmsdh") != NULL || strcmp(drv, "pcieh") == 0;
    if (strlen(ifname) >= IFNAMSIZ || strchr(ifname, '/')) return 0;
    snprintf(path, sizeof(path), "/sys/class/net/%s/phy80211", ifname);
    char *real = realpath(path, NULL);
    if (!real) return 0;
    snprintf(phy, sizeof(phy), "%s", real);
    free(real);
    return strncmp(phy, "/sys/devices/virtual/", 21) == 0 &&
           (access("/sys/module/dhd", F_OK) == 0 || access("/sys/module/bcmdhd", F_OK) == 0);
}

/* Unisoc's sprdwl (sc2355...) answers a station query with the whole interface's byte counters and one signal for all. */
static int stations_not_told_apart(const char *ifname) {
    char drv[64];
    return driver_name(ifname, drv, sizeof(drv)) && (strncmp(drv, "sc23", 4) == 0 || strncmp(drv, "sprd", 4) == 0);
}

/* ---- nl80211 over generic netlink (the phone has no iw) ---- */

#define NL_TIMEOUT_MS 4000        /* a query: the driver answers at once */
#define NL_SET_TIMEOUT_MS 20000   /* a change: the firmware may take its time */

struct nl { int fd; uint16_t family; uint32_t seq; };
struct req { char buf[256]; int len; };

/* Gets each reply message's attributes. */
typedef void (*reply_fn)(const char *attrs, int len, void *arg);

static struct nlmsghdr *req_head(struct req *r) { return (struct nlmsghdr *)r->buf; }

static void req_start(struct req *r, uint16_t type, uint16_t flags, uint8_t cmd, uint8_t version) {
    memset(r, 0, sizeof(*r));
    req_head(r)->nlmsg_type = type;
    req_head(r)->nlmsg_flags = NLM_F_REQUEST | flags;
    struct genlmsghdr *g = (struct genlmsghdr *)NLMSG_DATA(req_head(r));
    g->cmd = cmd;
    g->version = version;
    r->len = NLMSG_HDRLEN + GENL_HDRLEN;
}

static void put_attr(struct req *r, uint16_t type, const void *data, uint16_t dlen) {
    if (r->len + NLA_ALIGN(NLA_HDRLEN + dlen) > (int)sizeof(r->buf)) return;
    struct nlattr *a = (struct nlattr *)(r->buf + r->len);
    a->nla_type = type;
    a->nla_len = NLA_HDRLEN + dlen;
    if (dlen) memcpy((char *)a + NLA_HDRLEN, data, dlen);
    r->len += NLA_ALIGN(a->nla_len);
}
static void put_u32(struct req *r, uint16_t type, uint32_t v) { put_attr(r, type, &v, 4); }

/* The next attribute of [*p, *p + *len) -> its type, value and length; 0 at the end or when it doesn't fit. */
static int next_attr(const char **p, int *len, int *type, const char **val, int *vlen) {
    if (*len < NLA_HDRLEN) return 0;
    struct nlattr a;
    memcpy(&a, *p, sizeof(a));
    if (a.nla_len < NLA_HDRLEN || a.nla_len > *len) return 0;
    *type = a.nla_type & NLA_TYPE_MASK;
    *val = *p + NLA_HDRLEN;
    *vlen = a.nla_len - NLA_HDRLEN;
    int step = NLA_ALIGN(a.nla_len);
    if (step > *len) step = *len;
    *p += step;
    *len -= step;
    return 1;
}

/* Value of attribute [type] among [attrs, attrs + len), or NULL. */
static const char *find_attr(const char *attrs, int len, int type, int *vlen) {
    int t;
    const char *v;
    while (next_attr(&attrs, &len, &t, &v, vlen)) if (t == type) return v;
    return NULL;
}
static int attr_u32(const char *attrs, int len, int type, uint32_t *out) {
    int n;
    const char *v = find_attr(attrs, len, type, &n);
    if (!v || n < 4) return 0;
    memcpy(out, v, 4);
    return 1;
}

static long now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000L + t.tv_nsec / 1000000L;
}

/* Sends [r] and hands every reply message to [fn]: a dump ends with DONE, anything else with its ack. 0 or -errno
 * (-ETIMEDOUT when the end doesn't come within [timeout_ms]). */
static int nl_call(struct nl *nl, struct req *r, int timeout_ms, reply_fn fn, void *arg) {
    static char rep[65536] __attribute__((aligned(NLMSG_ALIGNTO)));
    struct nlmsghdr *h = req_head(r);
    if (!(h->nlmsg_flags & NLM_F_DUMP)) h->nlmsg_flags |= NLM_F_ACK;
    h->nlmsg_len = (uint32_t)r->len;
    h->nlmsg_seq = ++nl->seq;
    struct sockaddr_nl to;
    memset(&to, 0, sizeof(to));
    to.nl_family = AF_NETLINK;
    if (sendto(nl->fd, r->buf, (size_t)r->len, 0, (struct sockaddr *)&to, sizeof(to)) < 0) return -errno;

    long end = now_ms() + timeout_ms;
    for (;;) {
        long left = end - now_ms();
        if (left <= 0) return -ETIMEDOUT;
        struct timeval tv = { left / 1000, (left % 1000) * 1000 };
        setsockopt(nl->fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        struct sockaddr_nl from;
        struct iovec iov = { rep, sizeof(rep) };
        struct msghdr mh;
        memset(&mh, 0, sizeof(mh));
        mh.msg_name = &from;
        mh.msg_namelen = sizeof(from);
        mh.msg_iov = &iov;
        mh.msg_iovlen = 1;
        ssize_t n = recvmsg(nl->fd, &mh, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return errno == EAGAIN || errno == EWOULDBLOCK ? -ETIMEDOUT : -errno;
        }
        if (mh.msg_flags & MSG_TRUNC) return -EMSGSIZE;
        if (from.nl_pid != 0) continue;   /* only the kernel answers */
        const char *p = rep;
        int len = (int)n;
        while (len >= NLMSG_HDRLEN) {
            const struct nlmsghdr *m = (const struct nlmsghdr *)p;
            if (m->nlmsg_len < NLMSG_HDRLEN || m->nlmsg_len > (uint32_t)len) return -EBADMSG;
            int body = (int)m->nlmsg_len - NLMSG_HDRLEN;
            if (m->nlmsg_seq == nl->seq) {
                if (m->nlmsg_type == NLMSG_DONE) return 0;
                if (m->nlmsg_type == NLMSG_ERROR) {
                    if (body < (int)sizeof(int)) return -EBADMSG;
                    return ((const struct nlmsgerr *)NLMSG_DATA(m))->error;
                }
                if (m->nlmsg_type >= NLMSG_MIN_TYPE && body >= (int)GENL_HDRLEN && fn)
                    fn(p + NLMSG_HDRLEN + GENL_HDRLEN, body - GENL_HDRLEN, arg);
            }
            int step = NLMSG_ALIGN((int)m->nlmsg_len);
            if (step >= len) break;
            p += step;
            len -= step;
        }
    }
}

static void on_family(const char *attrs, int len, void *arg) {
    int n;
    const char *v = find_attr(attrs, len, CTRL_ATTR_FAMILY_ID, &n);
    if (v && n >= 2) memcpy(arg, v, 2);
}

/* Opens the socket and looks nl80211 up. 0 or -errno. */
static int nl_open(struct nl *nl) {
    memset(nl, 0, sizeof(*nl));
    nl->fd = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_GENERIC);
    if (nl->fd < 0) return -errno;
    struct sockaddr_nl me;
    memset(&me, 0, sizeof(me));
    me.nl_family = AF_NETLINK;
    int e = 0;
    if (bind(nl->fd, (struct sockaddr *)&me, sizeof(me)) < 0) e = -errno;
    if (e == 0) {
        struct req r;
        req_start(&r, GENL_ID_CTRL, 0, CTRL_CMD_GETFAMILY, 1);
        put_attr(&r, CTRL_ATTR_FAMILY_NAME, "nl80211", 8);
        e = nl_call(nl, &r, NL_TIMEOUT_MS, on_family, &nl->family);
        if (e == 0 && nl->family == 0) e = -ENOENT;
    }
    if (e != 0) close(nl->fd);
    return e;
}

/* What GET_INTERFACE says; -1 = not said. */
struct ifinfo { int type, ssid, freq, width, mbm, wiphy; };

static void on_interface(const char *attrs, int len, void *arg) {
    struct ifinfo *i = arg;
    uint32_t v;
    int n;
    if (attr_u32(attrs, len, NL80211_ATTR_IFTYPE, &v)) i->type = (int)v;
    if (attr_u32(attrs, len, NL80211_ATTR_WIPHY, &v)) i->wiphy = (int)v;
    if (attr_u32(attrs, len, NL80211_ATTR_WIPHY_FREQ, &v)) i->freq = (int)v;
    if (attr_u32(attrs, len, NL80211_ATTR_CHANNEL_WIDTH, &v)) i->width = (int)v;
    if (attr_u32(attrs, len, NL80211_ATTR_WIPHY_TX_POWER_LEVEL, &v)) i->mbm = (int)v;
    if (find_attr(attrs, len, NL80211_ATTR_SSID, &n) && n > 0) i->ssid = 1;
}

static int get_interface(struct nl *nl, uint32_t idx, struct ifinfo *i) {
    i->type = i->freq = i->width = i->mbm = i->wiphy = -1;
    i->ssid = 0;
    struct req r;
    req_start(&r, nl->family, 0, NL80211_CMD_GET_INTERFACE, 0);
    put_u32(&r, NL80211_ATTR_IFINDEX, idx);
    return nl_call(nl, &r, NL_TIMEOUT_MS, on_interface, i);
}

struct wiphy { int id, seen, ap, ht; };

/* One part of a (split) wiphy dump: a part may hold any subset of the attributes, or be about another radio. */
static void on_wiphy(const char *attrs, int len, void *arg) {
    struct wiphy *w = arg;
    uint32_t id;
    if (!attr_u32(attrs, len, NL80211_ATTR_WIPHY, &id) || (int)id != w->id) return;
    w->seen = 1;
    int n, t, vn;
    const char *v, *p = find_attr(attrs, len, NL80211_ATTR_SUPPORTED_IFTYPES, &n);
    if (p) while (next_attr(&p, &n, &t, &v, &vn)) if (t == NL80211_IFTYPE_AP) w->ap = 1;
    p = find_attr(attrs, len, NL80211_ATTR_WIPHY_BANDS, &n);
    if (p) while (next_attr(&p, &n, &t, &v, &vn)) {
        int cn;
        const char *c = t == NL80211_BAND_2GHZ ? find_attr(v, vn, NL80211_BAND_ATTR_HT_CAPA, &cn) : NULL;
        if (c && cn >= 2) w->ht = u16((const uint8_t *)c);
    }
}

struct sta { int seen, signal; uint64_t tx, rx; uint32_t tx_kbps, rx_kbps, idle_ms; };

static uint32_t bitrate_kbps(const char *attrs, int len) {
    uint32_t v;
    if (attr_u32(attrs, len, NL80211_RATE_INFO_BITRATE32, &v)) return v * 100;
    int n;
    const char *p = find_attr(attrs, len, NL80211_RATE_INFO_BITRATE, &n);
    return p && n >= 2 ? u16((const uint8_t *)p) * 100u : 0;
}

/* tx = towards the station, as in the Broadcom record. */
static void on_station(const char *attrs, int len, void *arg) {
    struct sta *s = arg;
    int n, k;
    const char *v, *i = find_attr(attrs, len, NL80211_ATTR_STA_INFO, &n);
    if (!i) return;
    s->seen = 1;
    uint32_t u;
    if (attr_u32(i, n, NL80211_STA_INFO_TX_BYTES, &u)) s->tx = u;
    if (attr_u32(i, n, NL80211_STA_INFO_RX_BYTES, &u)) s->rx = u;
    if ((v = find_attr(i, n, NL80211_STA_INFO_TX_BYTES64, &k)) && k >= 8) s->tx = u64((const uint8_t *)v);
    if ((v = find_attr(i, n, NL80211_STA_INFO_RX_BYTES64, &k)) && k >= 8) s->rx = u64((const uint8_t *)v);
    if (attr_u32(i, n, NL80211_STA_INFO_INACTIVE_TIME, &u)) s->idle_ms = u;
    if ((v = find_attr(i, n, NL80211_STA_INFO_SIGNAL, &k)) && k >= 1) s->signal = (int8_t)v[0];
    if ((v = find_attr(i, n, NL80211_STA_INFO_SIGNAL_AVG, &k)) && k >= 1 && (int8_t)v[0] < 0) s->signal = (int8_t)v[0];
    if ((v = find_attr(i, n, NL80211_STA_INFO_TX_BITRATE, &k))) s->tx_kbps = bitrate_kbps(v, k);
    if ((v = find_attr(i, n, NL80211_STA_INFO_RX_BITRATE, &k))) s->rx_kbps = bitrate_kbps(v, k);
}

/* The stations' lines on a driver that isn't Broadcom's. */
static int generic_stations(const char *ifname, char **macs, int count) {
    uint32_t idx = if_nametoindex(ifname);
    int per_station = !stations_not_told_apart(ifname);
    struct nl nl;
    int e = idx ? nl_open(&nl) : -ENODEV, opened = e == 0, asking = opened;
    for (int a = 0; a < count; a++) {
        uint8_t mac[6];
        if (parse_mac(macs[a], mac) != 0) { printf("ERR %s bad-mac\n", macs[a]); continue; }
        if (!asking) { printf("ERR %s nl80211-%d\n", macs[a], -e); continue; }
        if (!per_station) { printf("ERR %s not-per-station\n", macs[a]); continue; }
        struct sta s;
        memset(&s, 0, sizeof(s));
        struct req r;
        req_start(&r, nl.family, 0, NL80211_CMD_GET_STATION, 0);
        put_u32(&r, NL80211_ATTR_IFINDEX, idx);
        put_attr(&r, NL80211_ATTR_MAC, mac, 6);
        int se = nl_call(&nl, &r, NL_TIMEOUT_MS, on_station, &s);
        if (se == -ETIMEDOUT) { asking = 0; e = se; }   /* not again for every station */
        if (se != 0 || !s.seen) { printf("ERR %s nl80211-%d\n", macs[a], se ? -se : ENOENT); continue; }
        char rs[8];
        if (s.signal < 0 && s.signal > -110) snprintf(rs, sizeof(rs), "%d", s.signal); else strcpy(rs, "-");
        printf("STA %s %s %llu %llu %u %u %u\n", macs[a], rs, (unsigned long long)s.tx, (unsigned long long)s.rx,
               s.tx_kbps, s.rx_kbps, s.idle_ms / 1000);
    }
    if (opened) close(nl.fd);
    return 0;
}

/* Gets (type < 0) or sets the nl80211 interface type; prints the type when getting. */
static int iftype(const char *ifname, int type) {
    uint32_t idx = if_nametoindex(ifname);
    if (!idx) { printf("ERR iftype no-such-interface\n"); return 1; }
    struct nl nl;
    int e = nl_open(&nl);
    if (e != 0) { printf("ERR iftype nl80211-%d\n", -e); return 1; }
    struct ifinfo i;
    if (type >= 0) {
        struct req r;
        req_start(&r, nl.family, 0, NL80211_CMD_SET_INTERFACE, 0);
        put_u32(&r, NL80211_ATTR_IFINDEX, idx);
        put_u32(&r, NL80211_ATTR_IFTYPE, (uint32_t)type);
        e = nl_call(&nl, &r, NL_SET_TIMEOUT_MS, NULL, NULL);
    } else {
        e = get_interface(&nl, idx, &i);
    }
    close(nl.fd);
    if (e != 0) { printf("ERR iftype %d\n", -e); return 1; }
    if (type >= 0) return 0;
    if (i.type < 0) { printf("ERR iftype no-type\n"); return 1; }
    if (i.type == NL80211_IFTYPE_STATION) printf("station\n");
    else if (i.type == NL80211_IFTYPE_AP) printf("ap\n");
    else printf("%d\n", i.type);
    return 0;
}

/* -a, -u, -c and -p: one question (or a new power limit) about an interface's radio. */
static int radio(char what, const char *ifname, const char *value) {
    uint32_t idx = if_nametoindex(ifname);
    if (!idx) { printf("ERR %s no-such-interface\n", ifname); return 2; }
    struct nl nl;
    int e = nl_open(&nl);
    if (e != 0) { printf("ERR %s nl80211-%d\n", ifname, -e); return 2; }
    struct ifinfo i;
    struct wiphy w = { -1, 0, 0, -1 };
    struct req r;
    if (what == 'p' && value) {
        req_start(&r, nl.family, 0, NL80211_CMD_SET_WIPHY, 0);
        put_u32(&r, NL80211_ATTR_IFINDEX, idx);
        if (strcmp(value, "auto") == 0) {
            put_u32(&r, NL80211_ATTR_WIPHY_TX_POWER_SETTING, NL80211_TX_POWER_AUTOMATIC);
        } else {
            put_u32(&r, NL80211_ATTR_WIPHY_TX_POWER_SETTING, NL80211_TX_POWER_LIMITED);
            put_u32(&r, NL80211_ATTR_WIPHY_TX_POWER_LEVEL, (uint32_t)atoi(value) * 100);
        }
        e = nl_call(&nl, &r, NL_SET_TIMEOUT_MS, NULL, NULL);
    } else {
        e = get_interface(&nl, idx, &i);
    }
    if (e == 0 && what == 'a') {
        if (i.wiphy < 0) {
            e = -ENOENT;
        } else {
            w.id = i.wiphy;
            req_start(&r, nl.family, NLM_F_DUMP, NL80211_CMD_GET_WIPHY, 0);
            put_u32(&r, NL80211_ATTR_IFINDEX, idx);
            put_attr(&r, NL80211_ATTR_SPLIT_WIPHY_DUMP, NULL, 0);
            e = nl_call(&nl, &r, NL_TIMEOUT_MS, on_wiphy, &w);
            if (e == 0 && !w.seen) e = -ENOENT;
        }
    }
    close(nl.fd);
    if (e != 0) { printf("ERR %s nl80211-%d\n", ifname, -e); return 2; }
    if (value) return 0;
    if (what == 'a') {
        if (w.ht >= 0) printf("AP %d HT 0x%04x\n", w.ap, (unsigned)w.ht); else printf("AP %d HT -\n", w.ap);
    } else if (what == 'u') {
        int up = i.type == NL80211_IFTYPE_AP && i.ssid;
        printf("%s\n", up ? "up" : "down");
        return !up;
    } else if (what == 'c') {
        static const char *const mhz[] = { "20", "20", "40", "80", "160", "160" };   /* nl80211_chan_width */
        char f[16] = "-";
        if (i.freq > 0) snprintf(f, sizeof(f), "%d", i.freq);
        printf("CHAN %s %s\n", f, i.freq > 0 && i.width >= 0 && i.width < 6 ? mhz[i.width] : "-");
    } else {
        if (i.mbm >= 0) printf("TXPOWER %d\n", i.mbm / 100); else printf("TXPOWER -\n");
    }
    return 0;
}

int main(int argc, char **argv) {
    if (argc >= 3 && strcmp(argv[1], "-t") == 0) {
        if (argc == 3) return iftype(argv[2], -1);
        if (strcmp(argv[3], "station") == 0) return iftype(argv[2], NL80211_IFTYPE_STATION);
        if (strcmp(argv[3], "ap") == 0) return iftype(argv[2], NL80211_IFTYPE_AP);
        fprintf(stderr, "usage: mhwl -t <iface> [station|ap]\n");
        return 2;
    }
    if (argc >= 3 && strcmp(argv[1], "-k") == 0) {
        char drv[64];
        if (is_broadcom(argv[2])) printf("broadcom\n");
        else printf("generic %s\n", driver_name(argv[2], drv, sizeof(drv)) ? drv : "-");
        return 0;
    }
    if (argc >= 3 && argv[1][0] == '-' && argv[1][1] && strchr("aucp", argv[1][1]) && !argv[1][2]) {
        const char *value = argc > 3 && argv[1][1] == 'p' ? argv[3] : NULL;
        if (value && strcmp(value, "auto") != 0 && (atoi(value) < 1 || atoi(value) > 40)) {
            fprintf(stderr, "usage: mhwl -p <iface> [auto|<dbm>]\n");
            return 2;
        }
        return radio(argv[1][1], argv[2], value);
    }
    /* mhwl -g <iface> <iovar>          prints the integer value (e.g. qtxpower, chanspec)
     * mhwl -s <iface> <iovar> <value>  sets it */
    if (argc >= 4 && (strcmp(argv[1], "-g") == 0 || strcmp(argv[1], "-s") == 0)) {
        int set = argv[1][1] == 's';
        if (set && argc < 5) { fprintf(stderr, "usage: mhwl -s <iface> <iovar> <value>\n"); return 2; }
        if (!is_broadcom(argv[2])) { printf("ERR %s not-broadcom\n", argv[3]); return 1; }
        int fd = socket(AF_INET, SOCK_DGRAM, 0);
        if (fd < 0) { perror("socket"); return 1; }
        int32_t v = set ? (int32_t)strtol(argv[4], NULL, 0) : 0;
        int r = iovar_int(fd, argv[2], argv[3], set, &v);
        close(fd);
        if (r != 0) { printf("ERR %s ioctl-%d\n", argv[3], errno); return 1; }
        if (!set) printf("%s %d 0x%x\n", argv[3], v, (unsigned)v);
        return 0;
    }
    int hex = 0, a = 1;
    if (argc > 1 && strcmp(argv[1], "-x") == 0) { hex = 1; a = 2; }
    if (argc - a < 2) {
        fprintf(stderr, "usage: mhwl [-x] <iface> <mac> [<mac>...]\n");
        return 2;
    }
    const char *ifname = argv[a++];
    if (!is_broadcom(ifname)) {
        if (!hex) return generic_stations(ifname, argv + a, argc - a);
        printf("ERR %s not-broadcom\n", ifname);
        return 1;
    }
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) { perror("socket"); return 1; }

    static uint8_t buf[BUF_LEN];
    for (; a < argc; a++) {
        uint8_t mac[6];
        if (parse_mac(argv[a], mac) != 0) { printf("ERR %s bad-mac\n", argv[a]); continue; }
        if (sta_info(fd, ifname, mac, buf) != 0) { printf("ERR %s ioctl-%d\n", argv[a], errno); continue; }

        uint16_t ver = u16(buf + OFF_VER), len = u16(buf + OFF_LEN);
        if (hex) {
            printf("ver=%u len=%u\n", ver, len);
            for (int i = 0; i < len && i < BUF_LEN; i++) printf("%02x%s", buf[i], (i % 16 == 15) ? "\n" : " ");
            printf("\n");
            continue;
        }
        if (ver < 4 || len < MIN_LEN || memcmp(buf + OFF_EA, mac, 6) != 0) {
            printf("ERR %s layout-ver%u-len%u\n", argv[a], ver, len);
            continue;
        }
        int rssi = avg_rssi(buf + OFF_RSSI);
        if (rssi == 0) rssi = avg_rssi(buf + OFF_LAST_RSSI);
        char rs[8];
        if (rssi) snprintf(rs, sizeof(rs), "%d", rssi); else strcpy(rs, "-");
        printf("STA %s %s %llu %llu %u %u %u\n", argv[a], rs,
               (unsigned long long)u64(buf + OFF_TX_TOT_B), (unsigned long long)u64(buf + OFF_RX_TOT_B),
               u32(buf + OFF_TX_RATE), u32(buf + OFF_RX_RATE), u32(buf + OFF_IDLE));
    }
    close(fd);
    return 0;
}
