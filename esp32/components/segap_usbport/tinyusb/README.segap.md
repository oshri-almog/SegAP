# TinyUSB, SegAP's copy

Device stack of [TinyUSB](https://github.com/hathach/tinyusb) (MIT, `LICENSE`), commit `9adcc9304f92321432676690a86f895f832700e4`
(1 Dec 2026, newer than 0.21.0), cut down to what HaLowRouter uses (its `firmware/libraries/TinyUSB_HaLow`): core, FreeRTOS, CDC-ACM,
CDC-NCM, the DWC2 controller. Settings: `../src/tusb_config.h`.

Changes, each marked "SegAP" or "HaLowRouter" in the source:
- `tud_network_data_active()` (`class/net/ncm_device.c`): whether the computer has switched the adapter on.
- `tud_network_memory()` (`class/net/ncm_device.c`), `tud_cdc_memory()` (`class/cdc/cdc_device.c`): the blocks (13 KB) and FIFOs (2 KB)
  are allocated before `tusb_init()` and not static, so only the network mode pays for them, in PSRAM.

**Before an update:**
- `ntb_parameters` in `ncm_device.c` must keep `wNdbInDivisor` and `wNdbOutDivisor` at 4: since September 2026 Windows refuses an adapter
  that says 1 (Code 10). `test/run.sh usbnet` checks it, and the lengths of all descriptors.
- `xmit_insert_required_zlp()` must still end blocks that fill their last packet.
- The driver must stay without DMA (`CFG_TUD_DWC2_DMA_ENABLE` 0): with it the buffers need other memory, and the controller's fault with
  short SETUP packets counts.
