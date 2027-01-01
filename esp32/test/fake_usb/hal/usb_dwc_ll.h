// ESP-IDF's header for the controller's registers, which here are plain memory. What the hardware does by itself when a register is read or
// written is in model.c; the names below are replaced for that.
#pragma once
#define MODEL_FUNCTIONS(X) \
    X(void, grstctl_flush_nptx_fifo, (usb_dwc_dev_t *hw)) X(void, grstctl_flush_ptx_fifo, (usb_dwc_dev_t *hw)) \
    X(void, grstctl_flush_rx_fifo, (usb_dwc_dev_t *hw)) X(void, grstctl_core_soft_reset, (usb_dwc_dev_t *hw)) \
    X(bool, grstctl_is_ahb_idle, (usb_dwc_dev_t *hw)) X(uint32_t, gintsts_read_and_clear_intrs, (usb_dwc_dev_t *hw)) \
    X(void, gintsts_clear_intrs, (usb_dwc_dev_t *hw, uint32_t msk)) X(void, hprt_en_pwr, (usb_dwc_dev_t *hw)) \
    X(void, hprt_dis_pwr, (usb_dwc_dev_t *hw)) X(void, hprt_set_port_reset, (usb_dwc_dev_t *hw, bool reset)) \
    X(void, hprt_port_dis, (usb_dwc_dev_t *hw)) X(uint32_t, hprt_intr_read_and_clear, (usb_dwc_dev_t *hw)) \
    X(void, hprt_intr_clear, (usb_dwc_dev_t *hw, uint32_t msk)) X(uint32_t, haint_get_chan_intrs, (usb_dwc_dev_t *hw)) \
    X(void, hcchar_enable_chan, (volatile usb_dwc_host_chan_regs_t *ch)) X(void, hcchar_disable_chan, (volatile usb_dwc_host_chan_regs_t *ch)) \
    X(uint32_t, hcint_read_and_clear_intrs, (volatile usb_dwc_host_chan_regs_t *ch)) \
    X(void, hcdma_set_qtd_list_addr, (volatile usb_dwc_host_chan_regs_t *ch, void *list, uint32_t idx)) \
    X(int, hcdam_get_cur_qtd_idx, (usb_dwc_host_chan_regs_t *ch))
#define usb_dwc_ll_grstctl_flush_nptx_fifo idf_1
#define usb_dwc_ll_grstctl_flush_ptx_fifo idf_2
#define usb_dwc_ll_grstctl_flush_rx_fifo idf_3
#define usb_dwc_ll_grstctl_core_soft_reset idf_4
#define usb_dwc_ll_grstctl_is_ahb_idle idf_5
#define usb_dwc_ll_gintsts_read_and_clear_intrs idf_6
#define usb_dwc_ll_gintsts_clear_intrs idf_7
#define usb_dwc_ll_hprt_en_pwr idf_8
#define usb_dwc_ll_hprt_dis_pwr idf_9
#define usb_dwc_ll_hprt_set_port_reset idf_10
#define usb_dwc_ll_hprt_port_dis idf_11
#define usb_dwc_ll_hprt_intr_read_and_clear idf_12
#define usb_dwc_ll_hprt_intr_clear idf_13
#define usb_dwc_ll_haint_get_chan_intrs idf_14
#define usb_dwc_ll_hcchar_enable_chan idf_15
#define usb_dwc_ll_hcchar_disable_chan idf_16
#define usb_dwc_ll_hcint_read_and_clear_intrs idf_17
#define usb_dwc_ll_hcdma_set_qtd_list_addr idf_18
#define usb_dwc_ll_hcdam_get_cur_qtd_idx idf_19
#include_next "hal/usb_dwc_ll.h"
#undef usb_dwc_ll_grstctl_flush_nptx_fifo
#undef usb_dwc_ll_grstctl_flush_ptx_fifo
#undef usb_dwc_ll_grstctl_flush_rx_fifo
#undef usb_dwc_ll_grstctl_core_soft_reset
#undef usb_dwc_ll_grstctl_is_ahb_idle
#undef usb_dwc_ll_gintsts_read_and_clear_intrs
#undef usb_dwc_ll_gintsts_clear_intrs
#undef usb_dwc_ll_hprt_en_pwr
#undef usb_dwc_ll_hprt_dis_pwr
#undef usb_dwc_ll_hprt_set_port_reset
#undef usb_dwc_ll_hprt_port_dis
#undef usb_dwc_ll_hprt_intr_read_and_clear
#undef usb_dwc_ll_hprt_intr_clear
#undef usb_dwc_ll_haint_get_chan_intrs
#undef usb_dwc_ll_hcchar_enable_chan
#undef usb_dwc_ll_hcchar_disable_chan
#undef usb_dwc_ll_hcint_read_and_clear_intrs
#undef usb_dwc_ll_hcdma_set_qtd_list_addr
#undef usb_dwc_ll_hcdam_get_cur_qtd_idx
#define X(ret, name, args) ret usb_dwc_ll_##name args;
MODEL_FUNCTIONS(X)
#undef X
