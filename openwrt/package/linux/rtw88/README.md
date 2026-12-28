# Driver fix for RTL8812CU / RTL8822CU USB adapters (rtw88)

GPL-2.0, for the Linux kernel's `drivers/net/wireless/realtek/rtw88`. Not part of any package yet.

- `0001`: ours, written against 6.18.65. The driver drops a receive request that ended with a USB error; after four of them the
  adapter hears nobody until the driver is loaded again. The patch submits it again 10 ms later. Not in the kernel as of 2026-12-28.
- `0002` to `0004`: kernel commits bf14367719fa, aa7d92e83811 (both in 6.18.68) and 2ca95fcd555e. Needed with `0001`: after an error in
  the middle of a bundle of frames the driver would take the rest of it for a new header.

Tested on a Raspberry Pi Zero 2 W: 1040 real receive errors in 28.6 minutes survived; the original driver stopped after 4. Not cured: on a
badly disturbed USB bus the adapter can also stop sending, or drop off the bus. No test with a lock or memory checker.
