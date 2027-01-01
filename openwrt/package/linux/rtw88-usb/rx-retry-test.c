// SPDX-License-Identifier: GPL-2.0 OR BSD-3-Clause
/* Does the repaired rtw88_usb do what it should, in a running kernel? This module has all of usb.c in it and plays only
 * the USB core below it and mac80211 above it. No adapter is needed. kernel-test.sh builds it, also from the kernel's own
 * usb.c, which must fail, and loads it in a virtual machine.
 */
#include <linux/module.h>
#include <linux/random.h>
#include <linux/usb.h>
#include <linux/version.h>
#include <linux/vmalloc.h>
#include "main.h"
#include "debug.h"
#include "mac.h"
#include "reg.h"
#include "tx.h"
#include "rx.h"
#include "fw.h"
#include "ps.h"
#include "usb.h"

static DEFINE_SPINLOCK(lock);
static struct urb *flying[64];		/* handed to the "USB core" and not finished */
static int n_flying, n_submits, n_up, submit_error;

static int test_submit(struct urb *urb, gfp_t gfp)
{
	unsigned long flags;
	int ret = submit_error;

	if (atomic_read(&urb->reject))
		return -EPERM;
	spin_lock_irqsave(&lock, flags);
	submit_error = 0;
	if (!ret) {
		n_submits++;
		flying[n_flying++] = urb;
	}
	spin_unlock_irqrestore(&lock, flags);
	return ret;
}

/* What rtw88_core makes of a descriptor. Since 6.18.68 it refuses an impossible one itself. */
static int test_query(struct rtw_rx_pkt_stat *stat, const __le32 *desc)
{
	if (LINUX_VERSION_CODE >= KERNEL_VERSION(6, 18, 68) && (le32_to_cpu(desc[3]) & 0x7f) >= DESC_RATE_MAX)
		return -EINVAL;
	memset(stat, 0, sizeof(*stat));
	stat->pkt_len = le32_to_cpu(desc[0]) & 0x3fff;
	stat->drv_info_sz = (le32_to_cpu(desc[0]) >> 16 & 0xf) * 8;
	stat->shift = le32_to_cpu(desc[0]) >> 24 & 3;
	stat->is_c2h = le32_to_cpu(desc[2]) >> 28 & 1;
	return 0;
}

static void test_up(struct sk_buff *skb)
{
	n_up++;
	dev_kfree_skb_any(skb);
}

#define usb_submit_urb test_submit
#define ieee80211_rx_irqsafe(hw, skb) test_up(skb)
#define rtw_fw_c2h_cmd_rx_irqsafe(rtwdev, offset, skb) test_up(skb)
#define rtw_rx_stats(rtwdev, vif, skb) do { } while (0)
#define rtw_update_rx_freq_for_invalid(rtwdev, skb, status, stat) do { } while (0)
#if LINUX_VERSION_CODE >= KERNEL_VERSION(6, 18, 0)
#define rtw_rx_query_rx_desc(rtwdev, desc, stat, status) test_query(stat, (const __le32 *)(desc))
static struct rtw_chip_info chip = { .rx_pkt_desc_sz = 24, .tx_pkt_desc_sz = 48 };
#else
static void test_query_op(struct rtw_dev *rtwdev, u8 *desc, struct rtw_rx_pkt_stat *stat, struct ieee80211_rx_status *status)
{
	test_query(stat, (const __le32 *)desc);
}
static struct rtw_chip_ops ops = { .query_rx_desc = test_query_op };
static struct rtw_chip_info chip = { .rx_pkt_desc_sz = 24, .tx_pkt_desc_sz = 48, .ops = &ops };
#endif

#include "usb.c"

static bool failed;
#define CHECK(ok, text, ...) do { \
	bool good = (ok); \
	failed |= !good; \
	pr_info("rx-retry: %s " text "\n", good ? "ok  " : "FAIL", ##__VA_ARGS__); \
} while (0)

/* Ends a request, as the USB core does it: without sleeping. */
static bool finish(int status, const void *data, int length)
{
	struct urb *urb = NULL;

	spin_lock_irq(&lock);
	if (n_flying) {
		urb = flying[0];
		memmove(flying, flying + 1, --n_flying * sizeof(flying[0]));
	}
	spin_unlock_irq(&lock);
	if (!urb)
		return false;
	urb->status = status;
	urb->actual_length = length;
	if (length)
		memcpy(urb->transfer_buffer, data, length);
	local_bh_disable();
	urb->complete(urb);
	local_bh_enable();
	return true;
}

static struct rtw_dev *plug(void)
{
	struct rtw_dev *rtwdev = vzalloc(sizeof(struct rtw_dev) + sizeof(struct rtw_usb));
	struct rtw_usb *rtwusb = rtw_get_usb_priv(rtwdev);

	rtwdev->chip = &chip;
	rtwusb->rtwdev = rtwdev;
	rtwusb->udev = kzalloc(sizeof(struct usb_device), GFP_KERNEL);
	n_flying = n_submits = n_up = 0;
	if (rtw_usb_alloc_rx_bufs(rtwusb) || rtw_usb_init_rx(rtwdev))
		return NULL;
	rtw_usb_setup_rx(rtwdev);
	return rtwdev;
}

/* As rtw_usb_disconnect(). The requests that still fly end when they are cancelled. */
static void unplug(struct rtw_dev *rtwdev)
{
	struct rtw_usb *rtwusb = rtw_get_usb_priv(rtwdev);
	int i;

	for (i = 0; i < RTW_USB_RXCB_NUM; i++)
		atomic_inc(&rtwusb->rx_cb[i].rx_urb->reject);
	while (finish(-ENOENT, NULL, 0))
		;
	for (i = 0; i < RTW_USB_RXCB_NUM; i++)
		atomic_dec(&rtwusb->rx_cb[i].rx_urb->reject);
	rtw_usb_cancel_rx_bufs(rtwusb);
}

static void gone(struct rtw_dev *rtwdev)
{
	struct rtw_usb *rtwusb = rtw_get_usb_priv(rtwdev);

	rtw_usb_deinit_rx(rtwdev);
	rtw_usb_free_rx_bufs(rtwusb);
	kfree(rtwusb->udev);
	vfree(rtwdev);
}

/* A frame as the chip sends it: descriptor, 32 bytes about the signal, and length bytes; padded to 8. */
static int frame(u8 *at, int length, u32 w0, u32 w3)
{
	__le32 *desc = (__le32 *)at;

	memset(at, 0, 24);
	desc[0] = cpu_to_le32(length | 4 << 16 | BIT(26) | w0);
	desc[3] = cpu_to_le32(w3);
	return round_up(24 + 32 + length, 8);
}

static int __init rx_retry_init(void)
{
	static const int errors[] = { -EPROTO, -EILSEQ, -ETIME, -ECOMM, -EOVERFLOW };
	struct rtw_dev *rtwdev = plug();
	u8 *data = kzalloc(4096, GFP_KERNEL);
	int i, j, n, late = 0;

	CHECK(n_flying == 4, "four requests at the start: %d", n_flying);
	for (i = 0; i < 4; i++)
		finish(-EPROTO, NULL, 0);
	msleep(200);
	CHECK(n_flying == 4, "after four errors: %d requests wait for frames", n_flying);
	n = frame(data, 100, 0, 0);
	finish(0, data, n);
	msleep(50);
	CHECK(n_up == 1, "and a frame gets through: %d", n_up);

	for (i = 0; i < 200; i++) {
		for (j = get_random_u32_below(4); j >= 0; j--)
			finish(errors[i % 5], NULL, 0);
		msleep(5);
	}
	msleep(200);
	CHECK(n_flying == 4, "after some hundred errors: %d requests", n_flying);

	submit_error = -ENOMEM;
	finish(0, data, n);
	msleep(200);
	CHECK(n_flying == 4, "no memory for one: %d requests", n_flying);

	/* With a new adapter, so that the kernel's own driver has requests again and shows what it makes of these. */
	unplug(rtwdev);
	gone(rtwdev);
	rtwdev = plug();
	i = frame(data, 100, 0, 0);
	i += frame(data + i, 200, 0, 0);
	finish(0, data, i);
	msleep(50);
	CHECK(n_up == 2, "two good frames in one transfer: %d", n_up);
	n_up = 0;
	memset(data + n, 0xff, 1000);
	finish(0, data, n + 1000);
	msleep(50);
	CHECK(n_up == 1, "a good one, then rubbish: %d", n_up);
	n_up = 0;
	frame(data + n, 100, 0, 0x7f);
	finish(0, data, n + 160);
	msleep(50);
	CHECK(n_up == 1, "a good one, then an impossible speed: %d", n_up);
	n_up = 0;
	frame(data + n, 3000, 0, 0);
	finish(0, data, n + 100);
	msleep(50);
	CHECK(n_up == 1, "a good one, then one that says it is longer than the transfer: %d", n_up);

	n = n_submits;
	finish(-ESHUTDOWN, NULL, 0);
	finish(-EPIPE, NULL, 0);
	msleep(100);
	CHECK(n_submits == n, "an adapter that is gone isn't asked again");
	unplug(rtwdev);
	gone(rtwdev);

	/* Unplugged in the middle of errors: nothing may be sent after that. */
	for (i = 0; i < 300; i++) {
		rtwdev = plug();
		for (j = 0; j < 4; j++)
			finish(-EPROTO, NULL, 0);
		usleep_range(0, 1 + get_random_u32_below(14000));
		unplug(rtwdev);
		n = n_submits;
		if (i % 10 == 0)
			msleep(30);
		late += n_submits != n || n_flying;
		gone(rtwdev);
	}
	CHECK(!late, "unplugged 300 times during errors: %d late requests", late);
	kfree(data);
	pr_info("rx-retry: %s\n", failed ? "THERE ARE FAILURES" : "ALL GOOD");
	return -ECANCELED;	/* nothing is left to unload */
}
module_init(rx_retry_init);
