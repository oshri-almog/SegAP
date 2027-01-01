// The controllers: registers, channels, descriptor lists. Model: DWC2 in host mode with scatter/gather DMA, as ESP-IDF's HAL drives it.
#include <stdio.h>
#include "esp_intr_alloc.h"
#include "hal/usb_dwc_hal.h"
#include "hal/usb_dwc_ll.h"
#include "model.h"
#include "soc/usb_dwc_periph.h"

usb_dwc_dev_t USB_DWC_HS, USB_DWC_FS;
const usb_dwc_info_t usb_dwc_info = { .controllers = { { .supported_phys = USB_PHY_INST_UTMI_0, .irq = 0 }, { .supported_phys = USB_PHY_INST_FSLS_INTERN_0, .irq = 1 } } };
typeof(model) model;
void (*model_script)(void);

#define CONN (1u << 1)          // HPRT's own bits
#define ENCH (1u << 3)
typedef struct {
    usb_dwc_ll_dma_qtd_t *list;
    int idx, done;
    uint32_t hcint;
    uint32_t due;               // periodic: not before
    bool stop;                  // a halt was asked for
    bool never;                 // and is never answered
    uint32_t halt_at;           // "channel halted" comes then, 0 = not planned
} chan_t;
static struct fake_intr { void (*fn)(void *); void *arg; bool on, used; } irqs[2];
static struct {
    usb_dwc_dev_t *hw;
    bool there, conn, disc;     // something is plugged in; the port sees it; "disconnected" waits
    uint32_t hprt;              // interrupt bits
    uint32_t seen_at;
    uint32_t reset_done;
    chan_t ch[16];
} roots[2] = { { .hw = &USB_DWC_HS }, { .hw = &USB_DWC_FS } };
static bool isr;
bool model_in_isr(void) { return isr; }

static int root_of(const volatile void *p) { return (const char *)p >= (const char *)&USB_DWC_FS && (const char *)p < (const char *)(&USB_DWC_FS + 1); }
static chan_t *chan_of(const volatile usb_dwc_host_chan_regs_t *c) {
    int r = root_of(c);
    return &roots[r].ch[c - roots[r].hw->host_chans];
}
static void ids(int r) {
    usb_dwc_dev_t *hw = roots[r].hw;
    hw->gsnpsid_reg.val = 0x4F54400A;
    hw->ghwcfg2_reg.numhstchnl = (r ? 8 : 16) - 1;
    hw->ghwcfg2_reg.hsphytype = r ? 0 : 3;
    hw->ghwcfg3_reg.dfifodepth = r ? 200 : 896;
}

// ---------------------------------------------------------------- interrupts

esp_err_t esp_intr_alloc(int irq, int flags, void (*fn)(void *), void *arg, intr_handle_t *out) {
    ids(irq);
    irqs[irq] = (struct fake_intr){ .fn = fn, .arg = arg, .on = !(flags & ESP_INTR_FLAG_INTRDISABLED), .used = true };
    *out = &irqs[irq];
    return ESP_OK;
}
void esp_rom_delay_us(unsigned us) { (void)us; }
esp_err_t esp_intr_free(intr_handle_t h) { h->used = false; return ESP_OK; }
esp_err_t esp_intr_enable(intr_handle_t h) { h->on = true; return ESP_OK; }
esp_err_t esp_intr_disable(intr_handle_t h) { h->on = false; return ESP_OK; }

static uint32_t channels_pending(int r) {
    uint32_t m = 0;
    for (int i = 0; i < 16; i++)
        if (roots[r].ch[i].hcint & (roots[r].hw->host_chans[i].hcintmsk_reg.val | USB_DWC_LL_INTR_CHAN_XCS_XACT_ERR)) m |= 1u << i;
    return m & roots[r].hw->haintmsk_reg.val;
}
static uint32_t status(int r) {
    return (roots[r].disc ? USB_DWC_LL_INTR_CORE_DISCONNINT : 0) | (roots[r].hprt ? USB_DWC_LL_INTR_CORE_PRTINT : 0) |
           (channels_pending(r) ? USB_DWC_LL_INTR_CORE_HCHINT : 0);
}
void model_interrupts(void) {
    if (isr) return;
    for (int r = 0; r < 2; r++)
        for (int i = 0; irqs[r].used && irqs[r].on && roots[r].hw->gahbcfg_reg.glbllntrmsk && (status(r) & roots[r].hw->gintmsk_reg.val); i++) {
            assert(i < 1000 && "an interrupt is never cleared");
            isr = true;
            irqs[r].fn(irqs[r].arg);
            isr = false;
        }
}

// ---------------------------------------------------------------- what the registers do

void usb_dwc_ll_grstctl_flush_nptx_fifo(usb_dwc_dev_t *hw) { }
void usb_dwc_ll_grstctl_flush_ptx_fifo(usb_dwc_dev_t *hw) { }
void usb_dwc_ll_grstctl_flush_rx_fifo(usb_dwc_dev_t *hw) { }
bool usb_dwc_ll_grstctl_is_ahb_idle(usb_dwc_dev_t *hw) { return true; }
void usb_dwc_ll_grstctl_core_soft_reset(usb_dwc_dev_t *hw) {
    int r = root_of(hw);
    memset(hw, 0, sizeof *hw);
    ids(r);
    memset(roots[r].ch, 0, sizeof roots[r].ch);
    roots[r].conn = roots[r].disc = false;
    roots[r].hprt = 0;
    roots[r].reset_done = 0;
}
uint32_t usb_dwc_ll_gintsts_read_and_clear_intrs(usb_dwc_dev_t *hw) { int r = root_of(hw); uint32_t s = status(r); roots[r].disc = false; return s; }
void usb_dwc_ll_gintsts_clear_intrs(usb_dwc_dev_t *hw, uint32_t m) { if (m & USB_DWC_LL_INTR_CORE_DISCONNINT) roots[root_of(hw)].disc = false; }

static void disable_port(int r) {
    if (roots[r].hw->hprt_reg.prtena) roots[r].hprt |= ENCH;
    roots[r].hw->hprt_reg.prtena = 0;
}
static void unsee(int r) {
    if (!roots[r].conn) return;
    roots[r].conn = false;
    roots[r].disc = true;
    roots[r].reset_done = 0;
    disable_port(r);
    roots[r].hw->hprt_reg.prtconnsts = 0;
    mdev_t *d = md_on_root(r);
    if (d) md_off(d);
}
void usb_dwc_ll_hprt_en_pwr(usb_dwc_dev_t *hw) { int r = root_of(hw); hw->hprt_reg.prtpwr = 1; roots[r].seen_at = fake_now() + 5; }
void usb_dwc_ll_hprt_dis_pwr(usb_dwc_dev_t *hw) { int r = root_of(hw); hw->hprt_reg.prtpwr = 0; model.offs[r]++; unsee(r); }
void usb_dwc_ll_hprt_port_dis(usb_dwc_dev_t *hw) { disable_port(root_of(hw)); }
void usb_dwc_ll_hprt_set_port_reset(usb_dwc_dev_t *hw, bool on) {
    int r = root_of(hw);
    hw->hprt_reg.prtrst = on;
    if (on) {
        for (int i = 0; i < 16; i++) assert(!hw->host_chans[i].hcchar_reg.chena && "a reset while a channel runs");
        disable_port(r);
        model.resets[r]++;
    } else if (roots[r].conn) {
        roots[r].reset_done = fake_now() + 1;
    }
}
uint32_t usb_dwc_ll_hprt_intr_read_and_clear(usb_dwc_dev_t *hw) { int r = root_of(hw); uint32_t v = roots[r].hprt; roots[r].hprt = 0; return v; }
void usb_dwc_ll_hprt_intr_clear(usb_dwc_dev_t *hw, uint32_t m) { roots[root_of(hw)].hprt &= ~m; }
uint32_t usb_dwc_ll_haint_get_chan_intrs(usb_dwc_dev_t *hw) { return channels_pending(root_of(hw)); }

void usb_dwc_ll_hcdma_set_qtd_list_addr(volatile usb_dwc_host_chan_regs_t *c, void *list, uint32_t idx) {
    chan_t *h = chan_of(c);
    assert(!c->hcchar_reg.chena && "the list of a channel that runs");
    h->list = list;
    h->idx = (int)idx;
}
int usb_dwc_ll_hcdam_get_cur_qtd_idx(usb_dwc_host_chan_regs_t *c) { return chan_of(c)->idx; }
void usb_dwc_ll_hcchar_enable_chan(volatile usb_dwc_host_chan_regs_t *c) {
    chan_t *h = chan_of(c);
    assert(!c->hcchar_reg.chena && "a channel is started twice");
    c->hcchar_reg.chena = 1;
    c->hcchar_reg.chdis = 0;
    h->done = 0;
    h->stop = h->never = false;
}
void usb_dwc_ll_hcchar_disable_chan(volatile usb_dwc_host_chan_regs_t *c) {
    chan_t *h = chan_of(c);
    assert(c->hcchar_reg.chena && "a channel that is off is switched off");
    if (model.stuck > 0) { model.stuck--; h->never = true; }
    h->stop = true;
}
uint32_t usb_dwc_ll_hcint_read_and_clear_intrs(volatile usb_dwc_host_chan_regs_t *c) { chan_t *h = chan_of(c); uint32_t v = h->hcint; h->hcint = 0; return v; }

// ---------------------------------------------------------------- the bus

static void off(int r, int i, uint32_t why) {
    roots[r].hw->host_chans[i].hcchar_reg.chena = 0;
    roots[r].ch[i].hcint |= why | USB_DWC_LL_INTR_CHAN_CHHLTD;
    roots[r].ch[i].halt_at = 0;
}

static void fail(int r, int i, uint32_t why) {
    chan_t *h = &roots[r].ch[i];
    if (h->hcint) return;
    if (model.split <= 0) { off(r, i, why); return; }
    model.split--;
    // of the errors only these two raise an interrupt of their own
    h->hcint |= model.split_how == 2 ? USB_DWC_LL_INTR_CHAN_BNAINTR : USB_DWC_LL_INTR_CHAN_XCS_XACT_ERR;
    if (model.split_how) roots[r].hw->host_chans[i].hcchar_reg.chena = 0;
    if (model.split_how < 2) h->halt_at = fake_now() + (uint32_t)model.split_ms + 1;
}

// One packet of a channel. Returns whether something moved.
static bool packet(int r, int i) {
    usb_dwc_host_chan_regs_t *c = &roots[r].hw->host_chans[i];
    chan_t *h = &roots[r].ch[i];
    usb_dwc_ll_dma_qtd_t *q = &h->list[h->idx];
    if (!q->in_non_iso.active) { h->hcint |= USB_DWC_LL_INTR_CHAN_BNAINTR; return false; }
    const int ep = c->hcchar_reg.epnum, mps = c->hcchar_reg.mps, size = q->in_non_iso.xfer_size;
    mdev_t *d = md_find(r, (uint8_t)c->hcchar_reg.devaddr);
    bool end = false;
    if (!d || d->mute || d->failing) { fail(r, i, USB_DWC_LL_INTR_CHAN_XCS_XACT_ERR); return false; }
    if (q->out_non_iso.is_setup) {
        assert(size == 8 && !ep);
        md_setup(d, q->buffer);
        end = true;
        h->done = 8;
    } else if (c->hcchar_reg.epdir) {
        static uint8_t buf[1024];
        bool toggle = false;
        int n = md_in(d, ep, buf, mps, &toggle);
        if (n == M_NAK) return false;
        if (n < 0) { fail(r, i, n == M_STALL ? USB_DWC_LL_INTR_CHAN_STALL : USB_DWC_LL_INTR_CHAN_XCS_XACT_ERR); return false; }
        const bool ours = c->hctsiz_reg.pid != 0;
        md_ack(d, ep);
        if (ep && ours != toggle) { model.lost_tokens++; return true; }        // taken for one that came twice
        if (n > size - h->done) { fail(r, i, USB_DWC_LL_INTR_CHAN_BBLEER); return false; }
        if (n) memcpy(q->buffer + h->done, buf, (size_t)n);
        h->done += n;
        if (ep) c->hctsiz_reg.pid = ours ? 0 : 2;
        end = n < mps || h->done == size;
    } else {
        const int n = size - h->done < mps ? size - h->done : mps;
        const bool ours = c->hctsiz_reg.pid != 0;
        int e = md_out(d, ep, ours, q->buffer + h->done, n);
        if (e == M_NAK) return false;
        if (e < 0) { fail(r, i, e == M_STALL ? USB_DWC_LL_INTR_CHAN_STALL : USB_DWC_LL_INTR_CHAN_XCS_XACT_ERR); return false; }
        h->done += n;
        if (ep) c->hctsiz_reg.pid = ours ? 0 : 2;
        end = h->done == size;
    }
    if (!end) return true;
    q->in_non_iso.active = 0;
    q->in_non_iso.rx_status = 0;
    q->in_non_iso.xfer_size = (uint32_t)(size - h->done);
    h->done = 0;
    h->idx++;
    if (q->in_non_iso.eol) off(r, i, USB_DWC_LL_INTR_CHAN_XFERCOMPL);
    return true;
}

static void halts(int r) {
    for (int i = 0; i < 16; i++) {
        chan_t *h = &roots[r].ch[i];
        usb_dwc_host_chan_regs_t *c = &roots[r].hw->host_chans[i];
        if (h->halt_at && (int32_t)(fake_now() - h->halt_at) >= 0) { h->stop = false; off(r, i, 0); }
        else if (c->hcchar_reg.chena && h->stop && !h->never && !h->halt_at) {
            h->stop = false;
            off(r, i, model.halt_error > 0 ? USB_DWC_LL_INTR_CHAN_XCS_XACT_ERR : 0);
            if (model.halt_error > 0) model.halt_error--;
        }
    }
}

static bool round_(int r, int *budget) {
    bool moved = false;
    for (int i = 0; i < 16 && *budget; i++) {
        usb_dwc_host_chan_regs_t *c = &roots[r].hw->host_chans[i];
        chan_t *h = &roots[r].ch[i];
        if (!c->hcchar_reg.chena || h->stop || h->hcint || h->halt_at) continue;
        if (c->hcchar_reg.eptype == USB_DWC_XFER_TYPE_INTR) {
            if ((int32_t)(fake_now() - h->due) < 0) continue;
            h->due = fake_now() + 8;
        }
        if (packet(r, i)) { moved = true; --*budget; }
    }
    return moved;
}

void model_step(void) {
    for (int r = 0; r < 2; r++) {
        int budget = 2;
        if (roots[r].hw->hprt_reg.prtena) round_(r, &budget);
        halts(r);
    }
}

void dwc_connect(int r, bool on) {
    roots[r].there = on;
    if (on) roots[r].seen_at = fake_now() + 1;
    else unsee(r);
}

void model_ms(void) {
    if (model_script) model_script();
    md_ms();
    for (int r = 0; r < 2; r++) {
        usb_dwc_dev_t *hw = roots[r].hw;
        if (!irqs[r].used) continue;
        if (roots[r].there && !roots[r].conn && hw->hprt_reg.prtpwr && (int32_t)(fake_now() - roots[r].seen_at) >= 0) {
            roots[r].conn = true;
            hw->hprt_reg.prtconnsts = 1;
            roots[r].hprt |= CONN;
        }
        if (roots[r].reset_done && (int32_t)(fake_now() - roots[r].reset_done) >= 0) {
            roots[r].reset_done = 0;
            mdev_t *d = md_on_root(r);
            md_reset(d, !r && !hw->hcfg_reg.fslssupp);
            hw->hprt_reg.prtena = 1;
            hw->hprt_reg.prtspd = d->is_high ? USB_DWC_SPEED_HIGH : USB_DWC_SPEED_FULL;
            roots[r].hprt |= ENCH;
        }
        // a full-speed bus carries 19 packets of 64 bytes in a frame
        int budget = 19;
        for (int k = 0; k < 40; k++) {
            bool moved = hw->hprt_reg.prtena && round_(r, &budget);
            halts(r);
            model_interrupts();
            if (!moved || !budget) break;
        }
        int n = model_channels(r);
        if (n > model.chan_max[r]) model.chan_max[r] = n;
    }
}

int model_channels(int r) { return __builtin_popcount(roots[r].hw->haintmsk_reg.val); }
