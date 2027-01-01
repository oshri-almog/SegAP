/*
 * SPDX-FileCopyrightText: 2015-2026 Espressif Systems (Shanghai) CO LTD
 *
 * SPDX-License-Identifier: Apache-2.0
 */

#include "sdkconfig.h"
#include "usb_host_attr.h"
#include <stdlib.h>
#include <stdbool.h>
#include <string.h>
#include <sys/queue.h>
#include "esp_err.h"
#include "esp_check.h"
#include "esp_heap_caps.h"
#include "esp_bit_defs.h"
#include "esp_private/critical_section.h"
#include "esp_log.h"
#include "usb_private.h"
#include "hcd.h"
#include "hub.h"
#include "usbh.h"
#include "usb_ext_private.h"
#include "freertos/timers.h"

#if ENABLE_USB_HUBS
#include "ext_hub.h"
#include "ext_port.h"
#else
// Forward declaration when hubs are disabled
typedef struct ext_hub_s *ext_hub_handle_t;
#endif // ENABLE_USB_HUBS

/*
Implementation of the HUB driver that supports Root HUB with 2 Root Ports.
*/

#ifdef CONFIG_USB_HOST_HW_BUFFER_BIAS_IN
#define HUB_ROOT_HCD_PORT_FIFO_BIAS                 HCD_PORT_FIFO_BIAS_RX
#elif CONFIG_USB_HOST_HW_BUFFER_BIAS_PERIODIC_OUT
#define HUB_ROOT_HCD_PORT_FIFO_BIAS                 HCD_PORT_FIFO_BIAS_PTX
#else   // CONFIG_USB_HOST_HW_BUFFER_BIAS_BALANCED
#define HUB_ROOT_HCD_PORT_FIFO_BIAS                 HCD_PORT_FIFO_BIAS_BALANCED
#endif

#define PORT_REQ_DISABLE                            BIT0
#define PORT_REQ_RECOVER                            BIT1
#define PORT_REQ_SUSPEND                            BIT2
#define PORT_REQ_RESUME                             BIT3
#ifdef AUTO_PM_LIGHT_SLEEP
#define PORT_REQ_EXIT_LIGHT_SLEEP                   BIT4
#endif // AUTO_PM_LIGHT_SLEEP

/**
 * @brief Hub driver action flags
 */
typedef enum {
    HUB_DRIVER_ACTION_NONE                = 0,
    HUB_DRIVER_ACTION_ROOT0_EVENT         = BIT0,
    HUB_DRIVER_ACTION_ROOT0_REQ           = BIT1,
#if HCD_NUM_PORTS > 1
    HUB_DRIVER_ACTION_ROOT1_EVENT         = BIT2,
    HUB_DRIVER_ACTION_ROOT1_REQ           = BIT3,
#endif // HCD_NUM_PORTS > 1
    HUB_DRIVER_ACTION_FOLLOW              = BIT4,       // SegAP: every 250 ms, and when something was asked for
#if ENABLE_USB_HUBS
    HUB_DRIVER_ACTION_EXT_HUB             = BIT6,
    HUB_DRIVER_ACTION_EXT_PORT            = BIT7
#endif // ENABLE_USB_HUBS
} hub_flag_action_t;

/**
 * @brief Root port states
 */
typedef enum {
    ROOT_PORT_STATE_NOT_POWERED,    /**< Root port initialized and/or not powered */
    ROOT_PORT_STATE_POWERED,        /**< Root port is powered, device is not connected */
    ROOT_PORT_STATE_ENABLED,        /**< A device is connected, port has been reset, SOFs are sent */
    ROOT_PORT_STATE_SUSPENDED,      /**< Root port is suspended, no SOFs are sent */
} root_port_state_t;

/**
 * @brief Hub device tree node
 *
 * Object type of a node in the USB device tree that is maintained by the Hub driver
 */
struct dev_tree_node_s {
    TAILQ_ENTRY(dev_tree_node_s) tailq_entry;   /**< Entry for the device tree node object tailq */
    unsigned int uid;                           /**< Device's unique ID */
    ext_hub_handle_t parent;                    /**< Device's parent context (NULL for root hub ports, ext_hub_handle_t for external hub ports) */
    uint8_t port_num;                           /**< Device's parent port number */
    hcd_port_handle_t root_port_hdl;            /**< Root port handle this device ultimately hangs off */
    uint8_t dev_addr;                           /**< SegAP P6: its address, once it is enumerated; else 0 */
    uint8_t hub_addr;                           /**< SegAP P6: its hub's address, 0 = directly on the root port */
};

typedef struct dev_tree_node_s dev_tree_node_t;

typedef struct {
    struct {
        hcd_port_handle_t hdl;
        int index;
    } constant;
    struct {
        unsigned int reqs;
        root_port_state_t state;                    /**< Root port state */
    } dynamic;
    struct {                                        // SegAP. Written under the critical section
        bool on;                                    // P4: wanted
        bool cycle;                                 // P5: off, and on again when everything behind it is freed
        bool failed;                                // P10: something is connected directly, and didn't come up
        bool hub_lost;                              // P11
        uint8_t tries;
        TickType_t off_at, failed_at;
    } ext;
} root_hub_port_t;

typedef struct {
    struct {
        union {
            struct {
                hub_flag_action_t actions: 8;       /**< Hub actions */
                uint32_t light_sleep_auto_pm: 1;    /**< Root port was automatically suspended from light sleep callback, when entering light sleep */
                uint32_t reserved23: 23;            /**< Reserved */
            };
            uint32_t val;                           /**< Hub flag action value */
        } flags;                                    /**< Hub flags */
    } dynamic;                                      /**< Dynamic members. Require a critical section */

    struct {
        TAILQ_HEAD(tailhead_devs, dev_tree_node_s) dev_nodes_tailq;     /**< Tailq of attached devices */
    } single_thread;                                /**< Single thread members don't require a critical section so long as they are never accessed from multiple threads */

    root_hub_port_t root_hub_ports[HCD_NUM_PORTS];

    struct {                                        // SegAP
        TimerHandle_t timer;
        unsigned int enum_uid;                      // P10: the device that is being enumerated, 0 = none. Library's task only
        TickType_t enum_at;
        // Under the critical section
        usb_ext_place_t replug[4];
        int replug_num;
        usb_ext_place_t failed[8];
        int failed_num;
    } ext;

    struct {
        usb_proc_req_cb_t proc_req_cb;              /**< Process request callback */
        void *proc_req_cb_arg;                      /**< Process request callback argument */
        hub_event_cb_t event_cb;                    /**< Hub Driver event callback */
        void *event_cb_arg;                         /**< Event callback argument */
    } constant;                                     /**< Constant members. Do not change after installation thus do not require a critical section or mutex */
} hub_driver_t;

static hub_driver_t *p_hub_driver_obj = NULL;

const char *HUB_DRIVER_TAG = "HUB";

DEFINE_CRIT_SECTION_LOCK_STATIC(hub_driver_lock);
#define HUB_DRIVER_ENTER_CRITICAL_ISR()       esp_os_enter_critical_isr(&hub_driver_lock)
#define HUB_DRIVER_EXIT_CRITICAL_ISR()        esp_os_exit_critical_isr(&hub_driver_lock)
#define HUB_DRIVER_ENTER_CRITICAL()           esp_os_enter_critical(&hub_driver_lock)
#define HUB_DRIVER_EXIT_CRITICAL()            esp_os_exit_critical(&hub_driver_lock)
#define HUB_DRIVER_ENTER_CRITICAL_SAFE()      esp_os_enter_critical_safe(&hub_driver_lock)
#define HUB_DRIVER_EXIT_CRITICAL_SAFE()       esp_os_exit_critical_safe(&hub_driver_lock)

#define HUB_DRIVER_CHECK(cond, ret_val) ({              \
            if (unlikely(!(cond))) {                    \
                return (ret_val);                       \
            }                                           \
})
#define HUB_DRIVER_CHECK_FROM_CRIT(cond, ret_val) ({    \
            if (unlikely(!(cond))) {                    \
                HUB_DRIVER_EXIT_CRITICAL();             \
                return ret_val;                         \
            }                                           \
})

// ------------------------------------------------- Forward Declare ---------------------------------------------------

/**
 * @brief HCD port callback for a root port
 *
 * - This callback is called from the context of the HCD, so any event handling should be deferred to hub_process()
 * - Under the current HCD implementation, this callback should only be ever be called in an ISR
 * - This callback needs to call proc_req_cb to ensure that hub_process() gets a chance to run
 *
 * @param port_hdl HCD port handle
 * @param port_event HCD port event
 * @param user_arg Callback argument
 * @param in_isr Whether callback is in an ISR context
 * @return Whether a yield is required
 */
static bool root_port_callback(hcd_port_handle_t port_hdl, hcd_port_event_t port_event, void *user_arg, bool in_isr);

static void hub_ext_follow(void);

// ---------------------- Internal Logic ------------------------

static dev_tree_node_t *dev_tree_node_get_by_uid(unsigned int node_uid)
{
    dev_tree_node_t *dev_tree_node = NULL;
    dev_tree_node_t *dev_tree_iter;
    // Search the device tree nodes list for a device node with the specified parent
    TAILQ_FOREACH(dev_tree_iter, &p_hub_driver_obj->single_thread.dev_nodes_tailq, tailq_entry) {
        if (dev_tree_iter->uid == node_uid) {
            dev_tree_node = dev_tree_iter;
            break;
        }
    }
    return dev_tree_node;
}

/**
 * @brief Creates new device tree node and propagate HUB_EVENT_CONNECTED event
 *
 * @param parent Parent hub handle (NULL for root port devices)
 * @param port_num Root port index (for root devices) or downstream port number (for external hubs)
 * @param speed Enumerated device speed
 * @return esp_err_t
 */
static esp_err_t dev_tree_node_new(ext_hub_handle_t parent, uint8_t port_num, usb_speed_t speed)
{
    esp_err_t ret;

    // Get root port handle of the new device
    hcd_port_handle_t root_port_hdl = NULL;
    if (parent == NULL) {
        assert(port_num < HCD_NUM_PORTS);
        root_port_hdl = p_hub_driver_obj->root_hub_ports[port_num].constant.hdl;
    } else {
#ifdef ENABLE_USB_HUBS
        root_port_hdl = ext_hub_get_root_port(parent);
#else
        abort(); // External hub support is not enabled. parent must be NULL for root port devices
#endif // ENABLE_USB_HUBS
    }
    HUB_DRIVER_CHECK(root_port_hdl != NULL, ESP_ERR_INVALID_ARG);

    // Allocate memory for a new device tree node
    dev_tree_node_t *dev_tree_node = heap_caps_calloc(1, sizeof(dev_tree_node_t), MALLOC_CAP_DEFAULT);
    if (dev_tree_node == NULL) {
        return ESP_ERR_NO_MEM;
    }
    // Assign initial UID based on the current number of registered devices
    int device_num = 0;
    ESP_ERROR_CHECK(usbh_devs_num(&device_num));
    dev_tree_node->uid = device_num + 1;
    // Ensure the UID is unique
    while (usbh_devs_is_uid_in_use(dev_tree_node->uid)) {
        dev_tree_node->uid++;
        assert(dev_tree_node->uid != 0); // No overflow possible
    }

    dev_tree_node->parent = parent;
    dev_tree_node->port_num = port_num;
    dev_tree_node->root_port_hdl = root_port_hdl;
#if ENABLE_USB_HUBS
    dev_tree_node->hub_addr = parent ? ext_hub_get_addr(parent) : 0;    // SegAP P6
#endif // ENABLE_USB_HUBS

    // Initialize and register a new USBH Device with the assigned UID
    usbh_dev_params_t params = {
        .uid = dev_tree_node->uid,
        .speed = speed,
        .root_port_hdl = root_port_hdl,
        // TODO: IDF-10023 Move parent-child tree management responsibility to Hub Driver
        .parent_dev_hdl = NULL,
        .parent_port_num = port_num,
    };

    ret = usbh_devs_add(&params);
    if (ret != ESP_OK) {
        // Device registration may fail if there are no available HCD channels.
        goto fail;
    }

    HUB_DRIVER_ENTER_CRITICAL();        // SegAP P6: hub_ext_place() reads the list from other tasks
    TAILQ_INSERT_TAIL(&p_hub_driver_obj->single_thread.dev_nodes_tailq, dev_tree_node, tailq_entry);
    HUB_DRIVER_EXIT_CRITICAL();

    ESP_LOGD(HUB_DRIVER_TAG, "Device tree node (port %d, uid %d): new", dev_tree_node->port_num, dev_tree_node->uid);

    hub_event_data_t event_data = {
        .event = HUB_EVENT_CONNECTED,
        .connected = {
            .uid = dev_tree_node->uid,
        },
    };
    p_hub_driver_obj->constant.event_cb(&event_data, p_hub_driver_obj->constant.event_cb_arg);

    return ret;

fail:
    heap_caps_free(dev_tree_node);
    return ret;
}

static esp_err_t dev_tree_node_reset_completed(ext_hub_handle_t parent, uint8_t port_num)
{
    dev_tree_node_t *dev_tree_node = NULL;
    dev_tree_node_t *dev_tree_iter;
    // Search the device tree nodes list for a device node with the specified parent
    TAILQ_FOREACH(dev_tree_iter, &p_hub_driver_obj->single_thread.dev_nodes_tailq, tailq_entry) {
        if (dev_tree_iter->parent == parent &&
                dev_tree_iter->port_num == port_num) {
            dev_tree_node = dev_tree_iter;
            break;
        }
    }

    if (dev_tree_node == NULL) {
        ESP_LOGE(HUB_DRIVER_TAG, "Reset completed, but device tree node (port %d) not found", port_num);
        return ESP_ERR_NOT_FOUND;
    }

    hub_event_data_t event_data = {
        .event = HUB_EVENT_RESET_COMPLETED,
        .reset_completed = {
            .uid = dev_tree_node->uid,
        },
    };
    p_hub_driver_obj->constant.event_cb(&event_data, p_hub_driver_obj->constant.event_cb_arg);
    return ESP_OK;
}

static esp_err_t dev_tree_node_dev_gone(ext_hub_handle_t parent, uint8_t port_num)
{
    dev_tree_node_t *dev_tree_node = NULL;
    dev_tree_node_t *dev_tree_iter;
    // Search the device tree nodes list for a device node with the specified parent
    TAILQ_FOREACH(dev_tree_iter, &p_hub_driver_obj->single_thread.dev_nodes_tailq, tailq_entry) {
        if (dev_tree_iter->parent == parent &&
                dev_tree_iter->port_num == port_num) {
            dev_tree_node = dev_tree_iter;
            break;
        }
    }

    if (dev_tree_node == NULL) {
        ESP_LOGD(HUB_DRIVER_TAG, "Device tree node (port %d): not found on device gone", port_num);
        return ESP_ERR_NOT_FOUND;
    }

    ESP_LOGD(HUB_DRIVER_TAG, "Device tree node (port %d, uid=%d): device gone", port_num, dev_tree_node->uid);

    hub_event_data_t event_data = {
        .event = HUB_EVENT_DISCONNECTED,
        .disconnected = {
            .uid = dev_tree_node->uid,
        },
    };
    p_hub_driver_obj->constant.event_cb(&event_data, p_hub_driver_obj->constant.event_cb_arg);

    return ESP_OK;
}

/**
 * @brief Frees device tree node
 *
 * @return esp_err_t
 */
static esp_err_t dev_tree_node_remove_by_parent(ext_hub_handle_t parent, uint8_t port_num)
{
    dev_tree_node_t *dev_tree_node = NULL;
    dev_tree_node_t *dev_tree_iter;
    // Search the device tree nodes list for a device node with the specified parent
    TAILQ_FOREACH(dev_tree_iter, &p_hub_driver_obj->single_thread.dev_nodes_tailq, tailq_entry) {
        if (dev_tree_iter->parent == parent &&
                dev_tree_iter->port_num == port_num) {
            dev_tree_node = dev_tree_iter;
            break;
        }
    }

    if (dev_tree_node == NULL) {
        ESP_LOGW(HUB_DRIVER_TAG, "Device tree node (port %d): not found", port_num);
        return ESP_ERR_NOT_FOUND;
    }

    ESP_LOGD(HUB_DRIVER_TAG, "Device tree node (port %d, uid %d): freeing", port_num, dev_tree_node->uid);

    HUB_DRIVER_ENTER_CRITICAL();        // SegAP P6
    TAILQ_REMOVE(&p_hub_driver_obj->single_thread.dev_nodes_tailq, dev_tree_node, tailq_entry);
    HUB_DRIVER_EXIT_CRITICAL();
    heap_caps_free(dev_tree_node);
    return ESP_OK;
}

// ---------------------- Callbacks ------------------------

static bool USB_HOST_ISR_ATTR root_port_callback(hcd_port_handle_t port_hdl, hcd_port_event_t port_event, void *user_arg, bool in_isr)
{
    root_hub_port_t *root_hub_port = (root_hub_port_t *)user_arg;
    HUB_DRIVER_ENTER_CRITICAL_SAFE();
    if (root_hub_port->constant.index == 0) {
        p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_ROOT0_EVENT;
    } else {
#if HCD_NUM_PORTS > 1
        p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_ROOT1_EVENT;
#else
        abort();    // Should never occur
#endif // HCD_NUM_PORTS > 1
    }
    HUB_DRIVER_EXIT_CRITICAL_SAFE();
    assert(in_isr); // Currently, this callback should only ever be called from an ISR context
    return p_hub_driver_obj->constant.proc_req_cb(USB_PROC_REQ_SOURCE_HUB, in_isr, p_hub_driver_obj->constant.proc_req_cb_arg);
}

#ifdef ENABLE_USB_HUBS
static bool USB_HOST_ISR_ATTR ext_hub_callback(bool in_isr, void *user_arg)
{
    HUB_DRIVER_ENTER_CRITICAL_SAFE();
    p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_EXT_HUB;
    HUB_DRIVER_EXIT_CRITICAL_SAFE();
    return p_hub_driver_obj->constant.proc_req_cb(USB_PROC_REQ_SOURCE_HUB, in_isr, p_hub_driver_obj->constant.proc_req_cb_arg);
}

static void ext_port_callback(void *user_arg)
{
    HUB_DRIVER_ENTER_CRITICAL();
    p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_EXT_PORT;
    HUB_DRIVER_EXIT_CRITICAL();
    p_hub_driver_obj->constant.proc_req_cb(USB_PROC_REQ_SOURCE_HUB, false, p_hub_driver_obj->constant.proc_req_cb_arg);
}

static void ext_port_event_callback(ext_port_hdl_t port_hdl, ext_port_event_t event, void *arg)
{
    uint8_t port_num;
    ext_hub_handle_t ext_hub_hdl = (ext_hub_handle_t) ext_port_get_context(port_hdl);
    ESP_ERROR_CHECK(ext_port_get_port_num(port_hdl, &port_num));

    switch (event) {
    case EXT_PORT_CONNECTED:
        // First reset is done by ext_port logic
        usb_speed_t port_speed;

        if (ext_hub_port_get_speed(ext_hub_hdl, port_num, &port_speed) != ESP_OK) {
            goto new_ds_dev_err;
        }

        usb_speed_t parent_speed;
        ESP_ERROR_CHECK(ext_hub_get_speed(ext_hub_hdl, &parent_speed));
        if (parent_speed == USB_SPEED_HIGH) {
            if (port_speed != parent_speed) {
                ESP_LOGE(HUB_DRIVER_TAG, "Connected device is %s, transaction translator (TT) is not supported",
                (const char *[]) {
                    "LS", "FS", "HS"
                }[port_speed]);
                goto new_ds_dev_err;
            }
        }

        if (dev_tree_node_new(ext_hub_hdl, port_num, port_speed) != ESP_OK) {
            ESP_LOGE(HUB_DRIVER_TAG, "Failed to add new downstream device");
            goto new_ds_dev_err;
        }
        break;
new_ds_dev_err:
        // SegAP P1: From within this event: that is how the External Port Driver knows no device was
        // added, and so that no recycle will come (port_disable())
        ext_hub_port_disable(ext_hub_hdl, port_num);
        break;
    case EXT_PORT_RESET_COMPLETED:
        ESP_ERROR_CHECK(dev_tree_node_reset_completed(ext_hub_hdl, port_num));
        break;
    case EXT_PORT_DISCONNECTED:
        // The node could be freed by now, no need to verify the result here
        dev_tree_node_dev_gone(ext_hub_hdl, port_num);
        break;
    default:
        // Should never occur
        abort();
        break;
    }
}
#endif // ENABLE_USB_HUBS

// SegAP P10: what is connected here gets another start later
static void root_port_failed(root_hub_port_t *root_hub_port)
{
    HUB_DRIVER_ENTER_CRITICAL();
    root_hub_port->ext.failed = true;
    root_hub_port->ext.failed_at = xTaskGetTickCount();
    HUB_DRIVER_EXIT_CRITICAL();
}

// ---------------------- Handlers -------------------------
static void root_port_handle_events(root_hub_port_t *root_hub_port)
{
    hcd_port_handle_t root_port_hdl = root_hub_port->constant.hdl;
    hcd_port_event_t port_event = hcd_port_handle_event(root_port_hdl);
    switch (port_event) {
    case HCD_PORT_EVENT_NONE:
        // Nothing to do
        break;
    case HCD_PORT_EVENT_CONNECTION: {
        if (hcd_port_command(root_port_hdl, HCD_PORT_CMD_RESET) != ESP_OK) {
            ESP_LOGE(HUB_DRIVER_TAG, "Root port reset failed");
            goto reset_err;
        }
        ESP_LOGD(HUB_DRIVER_TAG, "Root port reset");
        usb_speed_t speed;
        if (hcd_port_get_speed(root_port_hdl, &speed) != ESP_OK) {
            goto new_dev_err;
        }

        if (dev_tree_node_new(NULL, root_hub_port->constant.index, speed) != ESP_OK) {
            ESP_LOGE(HUB_DRIVER_TAG, "Failed to add new device");
            goto new_dev_err;
        }

        // Change Port state
        HUB_DRIVER_ENTER_CRITICAL();
        root_hub_port->dynamic.state = ROOT_PORT_STATE_ENABLED;
        HUB_DRIVER_EXIT_CRITICAL();
        break;
new_dev_err:
        // We allow this to fail in case a disconnect/port error happens while disabling.
        hcd_port_command(root_port_hdl, HCD_PORT_CMD_DISABLE);
reset_err:
        root_port_failed(root_hub_port);    // SegAP P10
        break;
    }
    case HCD_PORT_EVENT_DISCONNECTION:
    case HCD_PORT_EVENT_ERROR:
    case HCD_PORT_EVENT_OVERCURRENT: {
        bool port_has_device = false;
        HUB_DRIVER_ENTER_CRITICAL();
        root_hub_port->ext.hub_lost = false;            // SegAP P11: what was lost is gone
        if (root_hub_port->dynamic.state != ROOT_PORT_STATE_NOT_POWERED) {
            root_hub_port->ext.failed = false;          // SegAP P10: pulled out: the next one starts afresh
            root_hub_port->ext.tries = 0;
        }
        switch (root_hub_port->dynamic.state) {
        case ROOT_PORT_STATE_POWERED: // This occurred before enumeration
            // Therefore, there's no device object to clean up, and we can go straight to port recovery
            root_hub_port->dynamic.reqs |= PORT_REQ_RECOVER;
            if (root_hub_port->constant.index == 0) {
                p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_ROOT0_REQ;
            } else {
#if HCD_NUM_PORTS > 1
                p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_ROOT1_REQ;
#else
                abort();    // Should never occur
#endif // HCD_NUM_PORTS > 1
            }
            break;
        case ROOT_PORT_STATE_NOT_POWERED: // The user turned off ports' power. Indicate to USBH that the device is gone
        case ROOT_PORT_STATE_ENABLED: // There is an enabled (active) device. Indicate to USBH that the device is gone
            port_has_device = true;
            break;
        case ROOT_PORT_STATE_SUSPENDED: // Device disconnected while hub still marked suspended (e.g. during light sleep)
            port_has_device = true;
            // Clear stale suspended state so resume-by-transfer is not attempted on a recovery port
            root_hub_port->dynamic.state = ROOT_PORT_STATE_ENABLED;
#ifdef AUTO_PM_LIGHT_SLEEP
            p_hub_driver_obj->dynamic.flags.light_sleep_auto_pm = 0;
#endif // AUTO_PM_LIGHT_SLEEP
            break;
        default:
            abort();    // Should never occur
            break;
        }
        HUB_DRIVER_EXIT_CRITICAL();

        if (port_has_device) {
            // The dev tree node may have already been removed via the recycle path
            // (USBH_EVENT_DEV_FREE -> hub_node_recycle) if the device was freed by
            // its clients before this disconnect event was processed by the hub
            // driver. In that case there is nothing more to report, so treat
            // ESP_ERR_NOT_FOUND as benign.
            const esp_err_t ret = dev_tree_node_dev_gone(NULL, root_hub_port->constant.index);
            if (ret == ESP_ERR_NOT_FOUND) {
                // SegAP P1: No node, so no recycle is coming to recover the port: its device was never
                // added (new_dev_err, then a power-off), or was freed before this event.
                // Recover it here, as for a port that had no device. root_port_req() ignores
                // a request the recycle has already served.
                HUB_DRIVER_ENTER_CRITICAL();
                root_hub_port->dynamic.reqs |= PORT_REQ_RECOVER;
                if (root_hub_port->constant.index == 0) {
                    p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_ROOT0_REQ;
                } else {
#if HCD_NUM_PORTS > 1
                    p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_ROOT1_REQ;
#else
                    abort();    // Should never occur
#endif // HCD_NUM_PORTS > 1
                }
                HUB_DRIVER_EXIT_CRITICAL();
            } else if (ret != ESP_OK) {
                ESP_ERROR_CHECK(ret);
            }
        }

        break;
    }
    case HCD_PORT_EVENT_REMOTE_WAKEUP:
        // Mark root port as ready to be resumed
        // We allow this to fail in case a disconnect/port error happens while remote wakeup.
        hub_root_mark_resume();
        break;
    default:
        abort();    // Should never occur
        break;
    }
}

static void root_port_req(root_hub_port_t *root_hub_port)
{
    unsigned int port_reqs;
    hcd_port_handle_t root_port_hdl = root_hub_port->constant.hdl;

    HUB_DRIVER_ENTER_CRITICAL();
    port_reqs = root_hub_port->dynamic.reqs;
    root_hub_port->dynamic.reqs = 0;
    HUB_DRIVER_EXIT_CRITICAL();

    if (port_reqs & PORT_REQ_DISABLE) {
        ESP_LOGD(HUB_DRIVER_TAG, "Disabling root port %d",  root_hub_port->constant.index);
        // We allow this to fail in case a disconnect/port error happens while disabling.
        hcd_port_command(root_port_hdl, HCD_PORT_CMD_DISABLE);
    }
    // SegAP P1: A disconnect that finds no device node and the recycle of a device freed before it can
    // both ask for recovery: only the first request finds the port still in recovery.
    if ((port_reqs & PORT_REQ_RECOVER) && hcd_port_get_state(root_port_hdl) == HCD_PORT_STATE_RECOVERY) {
        ESP_LOGD(HUB_DRIVER_TAG, "Recovering root port %d",  root_hub_port->constant.index);
        ESP_ERROR_CHECK(hcd_port_recover(root_port_hdl));

        // In case the port's power was turned off with usb_host_lib_set_root_port_power(false)
        // we will not turn on the power during port recovery
        HUB_DRIVER_ENTER_CRITICAL();
        const root_port_state_t root_state = root_hub_port->dynamic.state;
        HUB_DRIVER_EXIT_CRITICAL();

        if (root_state != ROOT_PORT_STATE_NOT_POWERED) {
            ESP_ERROR_CHECK(hcd_port_command(root_port_hdl, HCD_PORT_CMD_POWER_ON));
            HUB_DRIVER_ENTER_CRITICAL();
            root_hub_port->dynamic.state = ROOT_PORT_STATE_POWERED;
            HUB_DRIVER_EXIT_CRITICAL();
        }
    }
    if (port_reqs & PORT_REQ_SUSPEND) {
        ESP_LOGD(HUB_DRIVER_TAG, "Suspending root port %d",  root_hub_port->constant.index);

        HUB_DRIVER_ENTER_CRITICAL();
        const root_port_state_t root_state = root_hub_port->dynamic.state;
        HUB_DRIVER_EXIT_CRITICAL();

        // In case the port's state changed (disconnection, reconnection) prior to issuing PORT_REQ_SUSPEND request,
        // we will not proceed with the resuming sequence
        if (root_state != ROOT_PORT_STATE_ENABLED) {
            return;
        }

        const esp_err_t port_cmd_err = hcd_port_command(root_port_hdl, HCD_PORT_CMD_SUSPEND);
        switch (port_cmd_err) {
        case ESP_OK:
            // Root port suspended correctly
            break;
        case ESP_ERR_INVALID_RESPONSE:
            // Root port's state machine changed it's state during suspend command execution (port disconnect)
            // The root port is already in recovery state, which was set by dconn event interrupt, no further action needed
            return;
        default:
            // Fatal error occurred: Do ESP_ERROR_CHECK for backtrace
            ESP_ERROR_CHECK(port_cmd_err);
            return;
        }

        // Suspend command executed successfully, finish the suspend procedure
        HUB_DRIVER_ENTER_CRITICAL();
        root_hub_port->dynamic.state = ROOT_PORT_STATE_SUSPENDED;
        HUB_DRIVER_EXIT_CRITICAL();

        // Root port, including all the connected devices were suspended (global suspend)
        // Propagate the suspended event to clients
        usbh_devs_set_pm_actions_all(USBH_DEV_SUSPEND_EVT);
    }
    if (port_reqs & PORT_REQ_RESUME) {
        ESP_LOGD(HUB_DRIVER_TAG, "Resuming root port %d",  root_hub_port->constant.index);

        HUB_DRIVER_ENTER_CRITICAL();
        const root_port_state_t root_state = root_hub_port->dynamic.state;
        HUB_DRIVER_EXIT_CRITICAL();

        // In case the port's state changed (disconnection, reconnection) prior to issuing PORT_REQ_RESUME request,
        // we will not proceed with the resuming sequence
        if (root_state != ROOT_PORT_STATE_SUSPENDED) {
            return;
        }

        const esp_err_t port_cmd_err = hcd_port_command(root_port_hdl, HCD_PORT_CMD_RESUME);
        switch (port_cmd_err) {
        case ESP_OK:
            // Root port resumed correctly
            break;
        case ESP_ERR_INVALID_RESPONSE:
        case ESP_ERR_INVALID_STATE:
            // Root port's state machine changed during resume (port disconnect or stale hub suspend state).
            // The root port is already in recovery state, which was set by dconn event interrupt, no further action needed
            return;
        default:
            // Fatal error occurred: Do ESP_ERROR_CHECK for backtrace
            ESP_ERROR_CHECK(port_cmd_err);
            return;
        }

        // Resume command executed successfully, finish the resume procedure
        HUB_DRIVER_ENTER_CRITICAL();
        root_hub_port->dynamic.state = ROOT_PORT_STATE_ENABLED;
        HUB_DRIVER_EXIT_CRITICAL();

        // Root port, including all the connected devices were resumed (global resume)
        // Clear all EPs and propagate the resumed event to clients
        usbh_devs_set_pm_actions_all(USBH_DEV_RESUME | USBH_DEV_RESUME_EVT);    // NOLINT(clang-analyzer-optin.core.EnumCastOutOfRange)
    }
#ifdef AUTO_PM_LIGHT_SLEEP
    if (port_reqs & PORT_REQ_EXIT_LIGHT_SLEEP) {
        ESP_LOGD(HUB_DRIVER_TAG, "Root port %d exit light sleep sequence",  root_hub_port->constant.index);

        const hcd_port_state_t hcd_port_state = hcd_port_get_state(root_port_hdl);
        if (hcd_port_state == HCD_PORT_STATE_RECOVERY) {
            // We are about to deliver a deferred root port suspend event and the HCD port is currently in recovery state
            // That indicates, that the device has been disconnected during light sleep
            // Clock gating will be disabled by recovery routine, nothing to do here
            // Deferred suspend event will not be delivered
            return;
        }

        // Root port, including all the connected devices were suspended (global suspend)
        // Propagate the suspended event to clients
        usbh_devs_set_pm_actions_all(USBH_DEV_SUSPEND_EVT);
    }
#endif // AUTO_PM_LIGHT_SLEEP
}

static esp_err_t root_port_recycle(root_hub_port_t *root_hub_port)
{
    // Device is free, we can now request its port be recycled
    hcd_port_state_t port_state = hcd_port_get_state(root_hub_port->constant.hdl);
    HUB_DRIVER_ENTER_CRITICAL();
    // How the port is recycled will depend on the port's state
    switch (port_state) {
    case HCD_PORT_STATE_ENABLED:
    case HCD_PORT_STATE_SUSPENDED:
        root_hub_port->dynamic.reqs |= PORT_REQ_DISABLE;
        break;
    case HCD_PORT_STATE_RECOVERY:
        root_hub_port->dynamic.reqs |= PORT_REQ_RECOVER;
        break;
    default:
        // SegAP P10: a device that failed its enumeration is freed although it is still connected; its port is disabled by then, or off
        break;
    }
    if (root_hub_port->constant.index == 0) {
        p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_ROOT0_REQ;
    } else {
#if HCD_NUM_PORTS > 1
        p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_ROOT1_REQ;
#else
        abort();    // Should never occur
#endif // HCD_NUM_PORTS > 1
    }
    HUB_DRIVER_EXIT_CRITICAL();

    p_hub_driver_obj->constant.proc_req_cb(USB_PROC_REQ_SOURCE_HUB, false, p_hub_driver_obj->constant.proc_req_cb_arg);

    return ESP_OK;
}

// SegAP P4, and P1 (from hub_root_stop()). Refused while an event of the port waits to be handled, such as a device connecting just now.
static esp_err_t root_port_power_off(root_hub_port_t *root_hub_port)
{
    HUB_DRIVER_ENTER_CRITICAL();
    const root_port_state_t prev_state = root_hub_port->dynamic.state;
    root_hub_port->dynamic.state = ROOT_PORT_STATE_NOT_POWERED;
    HUB_DRIVER_EXIT_CRITICAL();
    if (prev_state == ROOT_PORT_STATE_NOT_POWERED) {
        return ESP_OK;
    }
    // A port in recovery has lost its device already. Its recovery comes once the
    // device is freed, from the recycle, or at once from the disconnect's handling if
    // there is no device node, and leaves it not powered, as its state now says.
    // Powering it off here would take it out of recovery before then, and a recycle
    // would find it in a state it can't recover from.
    if (hcd_port_get_state(root_hub_port->constant.hdl) == HCD_PORT_STATE_RECOVERY) {
        return ESP_OK;
    }
    const esp_err_t ret = hcd_port_command(root_hub_port->constant.hdl, HCD_PORT_CMD_POWER_OFF);
    if (ret != ESP_OK) {
        HUB_DRIVER_ENTER_CRITICAL();
        root_hub_port->dynamic.state = prev_state;
        HUB_DRIVER_EXIT_CRITICAL();
    }
    return ret;
}

static esp_err_t root_port_disable(root_hub_port_t *root_hub_port)
{
    hcd_port_state_t port_state = hcd_port_get_state(root_hub_port->constant.hdl);
    HUB_DRIVER_CHECK(port_state == HCD_PORT_STATE_ENABLED, ESP_ERR_INVALID_STATE);

    HUB_DRIVER_ENTER_CRITICAL();
    root_hub_port->dynamic.reqs |= PORT_REQ_DISABLE;
    if (root_hub_port->constant.index == 0) {
        p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_ROOT0_REQ;
    } else {
#if HCD_NUM_PORTS > 1
        p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_ROOT1_REQ;
#else
        abort();    // Should never occur
#endif // HCD_NUM_PORTS > 1
    }
    HUB_DRIVER_EXIT_CRITICAL();

    p_hub_driver_obj->constant.proc_req_cb(USB_PROC_REQ_SOURCE_HUB, false, p_hub_driver_obj->constant.proc_req_cb_arg);
    return ESP_OK;
}

// ------------------------------------------------------ SegAP --------------------------------------------------------

static bool hub_ext_ask(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    const bool there = p_hub_driver_obj != NULL;
    if (there) {
        p_hub_driver_obj->dynamic.flags.actions |= HUB_DRIVER_ACTION_FOLLOW;
    }
    HUB_DRIVER_EXIT_CRITICAL();
    if (there) {
        p_hub_driver_obj->constant.proc_req_cb(USB_PROC_REQ_SOURCE_HUB, false, p_hub_driver_obj->constant.proc_req_cb_arg);
    }
    return there;
}

static void hub_ext_timer_cb(TimerHandle_t timer)
{
    hub_ext_ask();
}

static dev_tree_node_t *dev_tree_node_get_by_addr(uint8_t dev_addr)
{
    dev_tree_node_t *node;
    TAILQ_FOREACH(node, &p_hub_driver_obj->single_thread.dev_nodes_tailq, tailq_entry) {
        if (node->dev_addr == dev_addr) {
            return node;
        }
    }
    return NULL;
}

// P4, P5, P10: the power of a root port follows what is wanted. Each step waits for what the hardware and the devices' clients still have to
// do: a port that is switched on before its devices are freed makes the library abort.
static void root_port_follow(root_hub_port_t *root_hub_port, TickType_t now)
{
    const hcd_port_state_t port_state = hcd_port_get_state(root_hub_port->constant.hdl);
    HUB_DRIVER_ENTER_CRITICAL();
    if (root_hub_port->ext.failed && root_hub_port->dynamic.state == ROOT_PORT_STATE_POWERED && port_state == HCD_PORT_STATE_DISCONNECTED &&
            now - root_hub_port->ext.failed_at > pdMS_TO_TICKS(2000)) {
        root_hub_port->ext.failed = false;      // nothing is there any more; it was pulled out while the port was off
        root_hub_port->ext.tries = 0;
    }
    if (root_hub_port->ext.failed && !root_hub_port->ext.cycle && p_hub_driver_obj->ext.enum_uid == 0 &&
            now - root_hub_port->ext.failed_at >= usb_ext_pause(root_hub_port->ext.tries)) {
        root_hub_port->ext.cycle = true;
        root_hub_port->ext.failed_at = now;
        if (root_hub_port->ext.tries < 255) {
            root_hub_port->ext.tries++;
        }
    }
    const bool on = root_hub_port->ext.on;
    const bool cycle = root_hub_port->ext.cycle;
    const TickType_t off_at = root_hub_port->ext.off_at;
    const root_port_state_t state = root_hub_port->dynamic.state;
    HUB_DRIVER_EXIT_CRITICAL();

    if (state != ROOT_PORT_STATE_NOT_POWERED) {
        if ((!on || cycle) && root_port_power_off(root_hub_port) == ESP_OK) {
            ESP_LOGI(HUB_DRIVER_TAG, "Root port %d off", root_hub_port->constant.index);
            HUB_DRIVER_ENTER_CRITICAL();
            root_hub_port->ext.off_at = now;
            HUB_DRIVER_EXIT_CRITICAL();
        }
        return;
    }
    if (!on || now - off_at < pdMS_TO_TICKS(USB_EXT_ROOT_OFF_MS) || hcd_port_get_state(root_hub_port->constant.hdl) != HCD_PORT_STATE_NOT_POWERED) {
        return;
    }
    dev_tree_node_t *node;
    TAILQ_FOREACH(node, &p_hub_driver_obj->single_thread.dev_nodes_tailq, tailq_entry) {
        if (node->root_port_hdl == root_hub_port->constant.hdl) {
            return;
        }
    }
    if (hcd_port_command(root_hub_port->constant.hdl, HCD_PORT_CMD_POWER_ON) != ESP_OK) {
        return;
    }
    ESP_LOGI(HUB_DRIVER_TAG, "Root port %d on", root_hub_port->constant.index);
    HUB_DRIVER_ENTER_CRITICAL();
    root_hub_port->dynamic.state = ROOT_PORT_STATE_POWERED;
    root_hub_port->ext.cycle = false;
    root_hub_port->ext.failed_at = now;
    root_hub_port->ext.hub_lost = false;
    HUB_DRIVER_EXIT_CRITICAL();
}

// P10: a device that answers nothing, or "not now" for ever, would keep the enumerator, and with it every other device
static void enum_follow(TickType_t now)
{
    if (p_hub_driver_obj->ext.enum_uid == 0 || now - p_hub_driver_obj->ext.enum_at < pdMS_TO_TICKS(USB_EXT_ENUM_MAX_MS)) {
        return;
    }
    p_hub_driver_obj->ext.enum_at = now;
    dev_tree_node_t *node = dev_tree_node_get_by_uid(p_hub_driver_obj->ext.enum_uid);
    if (node == NULL) {
        p_hub_driver_obj->ext.enum_uid = 0;
        return;
    }
    ESP_LOGW(HUB_DRIVER_TAG, "A device doesn't finish its enumeration");
    if (node->parent == NULL) {
        root_port_failed((root_hub_port_t *)hcd_port_get_context(node->root_port_hdl));
        dev_tree_node_dev_gone(NULL, node->port_num);
    } else {
#if ENABLE_USB_HUBS
        ext_hub_port_disable(node->parent, node->port_num);
#endif // ENABLE_USB_HUBS
    }
}

static void hub_ext_follow(void)
{
    const TickType_t now = xTaskGetTickCount();
    usb_ext_place_t list[8];
    HUB_DRIVER_ENTER_CRITICAL();
    const int replug_num = p_hub_driver_obj->ext.replug_num;
    memcpy(list, p_hub_driver_obj->ext.replug, sizeof(p_hub_driver_obj->ext.replug));
    p_hub_driver_obj->ext.replug_num = 0;
    HUB_DRIVER_EXIT_CRITICAL();
    for (int i = 0; i < replug_num; i++) {
        if (list[i].hub == 0) {
            HUB_DRIVER_ENTER_CRITICAL();
            p_hub_driver_obj->root_hub_ports[list[i].root].ext.cycle = true;
            HUB_DRIVER_EXIT_CRITICAL();
        } else {
#if ENABLE_USB_HUBS
            ext_hub_replug(list[i].hub, list[i].port);
#endif // ENABLE_USB_HUBS
        }
    }
    enum_follow(now);
    int n = 0;
#if ENABLE_USB_HUBS
    n = ext_hub_follow(now, list, 8);
#endif // ENABLE_USB_HUBS
    for (int i = 0; i < HCD_NUM_PORTS; i++) {
        root_hub_port_t *root_hub_port = &p_hub_driver_obj->root_hub_ports[i];
        if (root_hub_port->constant.hdl == NULL) {
            continue;
        }
        root_port_follow(root_hub_port, now);
        if (root_hub_port->ext.failed && n < 8) {
            list[n++] = (usb_ext_place_t) { .root = i, .hub = 0, .port = 1 };
        }
    }
    HUB_DRIVER_ENTER_CRITICAL();
    memcpy(p_hub_driver_obj->ext.failed, list, sizeof(list));
    p_hub_driver_obj->ext.failed_num = n;
    HUB_DRIVER_EXIT_CRITICAL();
}

void hub_ext_enum_started(unsigned int uid)
{
    p_hub_driver_obj->ext.enum_uid = uid;
    p_hub_driver_obj->ext.enum_at = xTaskGetTickCount();
}

void hub_ext_enum_completed(unsigned int uid, uint8_t dev_addr)
{
    p_hub_driver_obj->ext.enum_uid = 0;
    dev_tree_node_t *node = dev_tree_node_get_by_uid(uid);
    if (node == NULL) {
        return;
    }
    root_hub_port_t *root_hub_port = (root_hub_port_t *)hcd_port_get_context(node->root_port_hdl);
    HUB_DRIVER_ENTER_CRITICAL();
    node->dev_addr = dev_addr;
    if (node->parent == NULL) {
        root_hub_port->ext.failed = false;
        root_hub_port->ext.tries = 0;
    }
    HUB_DRIVER_EXIT_CRITICAL();
}

void hub_ext_enum_canceled(unsigned int uid)
{
    p_hub_driver_obj->ext.enum_uid = 0;
    dev_tree_node_t *node = dev_tree_node_get_by_uid(uid);
    // Behind a hub its port does the rest. Directly on a root port the device is still connected, or it is gone and being freed already
    if (node == NULL || node->parent != NULL || hcd_port_get_state(node->root_port_hdl) != HCD_PORT_STATE_ENABLED) {
        return;
    }
    root_port_failed((root_hub_port_t *)hcd_port_get_context(node->root_port_hdl));
    usbh_devs_remove(uid);      // frees its channel
}

void hub_ext_hub_lost(uint8_t dev_addr)
{
    dev_tree_node_t *node = dev_tree_node_get_by_addr(dev_addr);
    if (node == NULL || hcd_port_get_state(node->root_port_hdl) != HCD_PORT_STATE_ENABLED) {
        return;
    }
    ESP_LOGE(HUB_DRIVER_TAG, "Hub %d stopped working", dev_addr);
    if (node->parent != NULL) {
#if ENABLE_USB_HUBS
        ext_hub_replug(ext_hub_get_addr(node->parent), node->port_num);     // a hub behind a hub: its port is enough
#endif // ENABLE_USB_HUBS
        return;
    }
    root_hub_port_t *root_hub_port = (root_hub_port_t *)hcd_port_get_context(node->root_port_hdl);
    HUB_DRIVER_ENTER_CRITICAL();
    root_hub_port->ext.hub_lost = true;
    HUB_DRIVER_EXIT_CRITICAL();
}

uint8_t hub_ext_root_index(hcd_port_handle_t root_port_hdl)
{
    return root_port_hdl ? (uint8_t)((root_hub_port_t *)hcd_port_get_context(root_port_hdl))->constant.index : 0;
}

esp_err_t hub_ext_place(uint8_t dev_addr, usb_ext_place_t *out)
{
    HUB_DRIVER_CHECK(out != NULL && dev_addr != 0, ESP_ERR_INVALID_ARG);
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    const dev_tree_node_t *node = dev_tree_node_get_by_addr(dev_addr);
    HUB_DRIVER_CHECK_FROM_CRIT(node != NULL, ESP_ERR_NOT_FOUND);
    *out = (usb_ext_place_t) { .root = 0, .hub = node->hub_addr, .port = node->hub_addr ? node->port_num : 1 };
    for (int i = 0; i < HCD_NUM_PORTS; i++) {
        if (p_hub_driver_obj->root_hub_ports[i].constant.hdl == node->root_port_hdl) {
            out->root = i;
        }
    }
    HUB_DRIVER_EXIT_CRITICAL();
    return ESP_OK;
}

static bool root_index_ok(uint8_t root)
{
    return p_hub_driver_obj != NULL && root < HCD_NUM_PORTS && p_hub_driver_obj->root_hub_ports[root].constant.hdl != NULL;
}

esp_err_t hub_ext_replug(const usb_ext_place_t *at)
{
    HUB_DRIVER_CHECK(at != NULL && root_index_ok(at->root), ESP_ERR_INVALID_ARG);
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj->ext.replug_num < 4, ESP_ERR_NOT_FINISHED);
    p_hub_driver_obj->ext.replug[p_hub_driver_obj->ext.replug_num++] = *at;
    HUB_DRIVER_EXIT_CRITICAL();
    return hub_ext_ask() ? ESP_OK : ESP_ERR_INVALID_STATE;
}

int hub_ext_failed(usb_ext_place_t *out, int max)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, 0);
    const int n = p_hub_driver_obj->ext.failed_num < max ? p_hub_driver_obj->ext.failed_num : max;
    for (int i = 0; i < n; i++) {
        out[i] = p_hub_driver_obj->ext.failed[i];
    }
    HUB_DRIVER_EXIT_CRITICAL();
    return n;
}

bool hub_ext_is_hub_lost(uint8_t root)
{
    return root_index_ok(root) && p_hub_driver_obj->root_hub_ports[root].ext.hub_lost;
}

esp_err_t hub_ext_root_power(uint8_t root, bool on)
{
    HUB_DRIVER_CHECK(root_index_ok(root), ESP_ERR_INVALID_ARG);
    HUB_DRIVER_ENTER_CRITICAL();
    p_hub_driver_obj->root_hub_ports[root].ext.on = on;
    HUB_DRIVER_EXIT_CRITICAL();
    return hub_ext_ask() ? ESP_OK : ESP_ERR_INVALID_STATE;
}

int hub_ext_free_channels(uint8_t root)
{
    return root_index_ok(root) ? hcd_port_free_channels(p_hub_driver_obj->root_hub_ports[root].constant.hdl) : 0;
}

// ---------------------------------------------- Hub Driver Functions -------------------------------------------------

esp_err_t hub_install(hub_config_t *hub_config, void **client_ret)
{
    HUB_DRIVER_CHECK(hub_config != NULL && client_ret != NULL && hub_config->port_map != 0, ESP_ERR_INVALID_ARG);
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj == NULL, ESP_ERR_INVALID_STATE);
    HUB_DRIVER_EXIT_CRITICAL();
    esp_err_t ret = ESP_FAIL;

    // Allocate Hub driver object
    hub_driver_t *hub_driver_obj = heap_caps_calloc(1, sizeof(hub_driver_t), MALLOC_CAP_DEFAULT);
    if (hub_driver_obj == NULL) {
        return ESP_ERR_NO_MEM;
    }

#if ENABLE_USB_HUBS
    // Install External Port driver
    ext_port_driver_config_t ext_port_config = {
        .proc_req_cb = ext_port_callback,
        .event_cb = ext_port_event_callback,
        .hub_request_cb = ext_hub_request,
    };
    ret = ext_port_install(&ext_port_config);
    if (ret != ESP_OK) {
        goto err_ext_port;
    }

    // Install External HUB driver
    ext_hub_config_t ext_hub_config = {
        .proc_req_cb = ext_hub_callback,
        .port_driver = ext_port_get_driver(),
    };
    ret = ext_hub_install(&ext_hub_config);
    if (ret != ESP_OK) {
        ESP_LOGE(HUB_DRIVER_TAG, "Ext hub install error: %s", esp_err_to_name(ret));
        goto err_ext_hub;
    }
    *client_ret = ext_hub_get_client();
#else
    *client_ret = NULL;
#endif // ENABLE_USB_HUBS

    // Initialize HCD port(s)
    root_hub_port_t *root_hub_port = hub_driver_obj->root_hub_ports;
    for (int i = 0; i < HCD_NUM_PORTS; i++, root_hub_port++) {
        if (hub_config->port_map & BIT(i)) {
            const hcd_port_config_t port_config = {
                .callback = root_port_callback,
                .callback_arg = root_hub_port, // To access the root hub port from the callback which is called from an ISR
                .context = root_hub_port,
                .intr_flags = hub_config->intr_flags,
                .fifo_config = hub_config->fifo_config,
                .fsls_only = hub_config->fsls_only,
            };
            ret = hcd_port_init(i, &port_config, &root_hub_port->constant.hdl);
            if (ret != ESP_OK) {
                ESP_LOGE(HUB_DRIVER_TAG, "HCD Port %d init error: %s", i, esp_err_to_name(ret));
                goto err;
            }
            root_hub_port->constant.index = i;
            root_hub_port->dynamic.state = ROOT_PORT_STATE_NOT_POWERED;
        }
    }

    // Initialize Hub driver object
    hub_driver_obj->constant.proc_req_cb = hub_config->proc_req_cb;
    hub_driver_obj->constant.proc_req_cb_arg = hub_config->proc_req_cb_arg;
    hub_driver_obj->constant.event_cb = hub_config->event_cb;
    hub_driver_obj->constant.event_cb_arg = hub_config->event_cb_arg;
    TAILQ_INIT(&hub_driver_obj->single_thread.dev_nodes_tailq);
    hub_driver_obj->ext.timer = xTimerCreate("usb_ext", pdMS_TO_TICKS(USB_EXT_FOLLOW_MS), pdTRUE, NULL, hub_ext_timer_cb);  // SegAP
    if (hub_driver_obj->ext.timer == NULL) {
        ret = ESP_ERR_NO_MEM;
        goto err;
    }

    HUB_DRIVER_ENTER_CRITICAL();
    if (p_hub_driver_obj != NULL) {
        HUB_DRIVER_EXIT_CRITICAL();
        ret = ESP_ERR_INVALID_STATE;
        goto err;
    }
    p_hub_driver_obj = hub_driver_obj;
    HUB_DRIVER_EXIT_CRITICAL();

    xTimerStart(hub_driver_obj->ext.timer, portMAX_DELAY);  // SegAP
    return ret;

err:
    if (hub_driver_obj->ext.timer) {
        xTimerDelete(hub_driver_obj->ext.timer, portMAX_DELAY);
    }
    for (int i = 0; i < HCD_NUM_PORTS; i++) {
        if (hub_driver_obj->root_hub_ports[i].constant.hdl) {
            ESP_ERROR_CHECK(hcd_port_deinit(hub_driver_obj->root_hub_ports[i].constant.hdl));
        }
    }
#if ENABLE_USB_HUBS
    ext_hub_uninstall();
err_ext_hub:
    ext_port_uninstall();
err_ext_port:
#endif // ENABLE_USB_HUBS
    heap_caps_free(hub_driver_obj);
    return ret;
}

esp_err_t hub_uninstall(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    for (int i = 0; i < HCD_NUM_PORTS; i++) {
        if (p_hub_driver_obj->root_hub_ports[i].constant.hdl == NULL) {
            continue;
        }
        HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj->root_hub_ports[i].dynamic.state == ROOT_PORT_STATE_NOT_POWERED,
                                   ESP_ERR_INVALID_STATE);
    }
    hub_driver_t *hub_driver_obj = p_hub_driver_obj;
    p_hub_driver_obj = NULL;
    HUB_DRIVER_EXIT_CRITICAL();

    xTimerDelete(hub_driver_obj->ext.timer, portMAX_DELAY);     // SegAP
#if ENABLE_USB_HUBS
    ESP_ERROR_CHECK(ext_hub_uninstall());
    ESP_ERROR_CHECK(ext_port_uninstall());
#endif // ENABLE_USB_HUBS

    for (int i = 0; i < HCD_NUM_PORTS; i++) {
        if (hub_driver_obj->root_hub_ports[i].constant.hdl) {
            ESP_ERROR_CHECK(hcd_port_deinit(hub_driver_obj->root_hub_ports[i].constant.hdl));
        }
    }
    // Free Hub driver resources
    heap_caps_free(hub_driver_obj);
    return ESP_OK;
}

esp_err_t hub_root_start(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    for (int i = 0; i < HCD_NUM_PORTS; i++) {
        if (p_hub_driver_obj->root_hub_ports[i].constant.hdl == NULL) {
            continue;
        }
        HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj->root_hub_ports[i].dynamic.state == ROOT_PORT_STATE_NOT_POWERED,
                                   ESP_ERR_INVALID_STATE);
    }
    HUB_DRIVER_EXIT_CRITICAL();
    // Power ON all enabled root ports
    esp_err_t ret = ESP_OK;
    for (int i = 0; i < HCD_NUM_PORTS; i++) {
        hcd_port_handle_t root_port_hdl = p_hub_driver_obj->root_hub_ports[i].constant.hdl;
        if (root_port_hdl == NULL) {
            continue;
        }
        const esp_err_t port_ret = hcd_port_command(root_port_hdl, HCD_PORT_CMD_POWER_ON);
        if (port_ret != ESP_OK) {
            ESP_LOGD(HUB_DRIVER_TAG, "Root port %d power on failed", i);
            ret = port_ret;
            goto fail;
        }
        HUB_DRIVER_ENTER_CRITICAL();
        p_hub_driver_obj->root_hub_ports[i].dynamic.state = ROOT_PORT_STATE_POWERED;
        p_hub_driver_obj->root_hub_ports[i].ext.on = true;      // SegAP P4
        HUB_DRIVER_EXIT_CRITICAL();
    }
    return ret;
fail:
    // Roll back to a consistent state
    hub_root_stop();
    return ret;
}

esp_err_t hub_root_stop(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    HUB_DRIVER_EXIT_CRITICAL();
    // SegAP P1, P4: a port that refuses is left as it was, for the caller to try again
    for (int i = 0; i < HCD_NUM_PORTS; i++) {
        root_hub_port_t *root_hub_port = &p_hub_driver_obj->root_hub_ports[i];
        if (root_hub_port->constant.hdl == NULL) {
            continue;
        }
        HUB_DRIVER_ENTER_CRITICAL();
        root_hub_port->ext.on = false;
        root_hub_port->ext.off_at = xTaskGetTickCount();
        HUB_DRIVER_EXIT_CRITICAL();
        const esp_err_t ret = root_port_power_off(root_hub_port);
        if (ret != ESP_OK) {
            return ret;
        }
    }
    return ESP_OK;
}

bool hub_root_is_suspended(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, false);

    // TODO: Suspend/Resume API is currently available only for single host configuration.
    // Pick the first root port that is enabled
    root_hub_port_t *root_hub_port = &p_hub_driver_obj->root_hub_ports[0];
#if HCD_NUM_PORTS > 1
    if (!root_hub_port->constant.hdl) {
        root_hub_port = &p_hub_driver_obj->root_hub_ports[1];
    }
#endif
    assert(root_hub_port->constant.hdl);
    HUB_DRIVER_CHECK_FROM_CRIT(root_hub_port->dynamic.state == ROOT_PORT_STATE_SUSPENDED, false);
    hcd_port_handle_t root_port_hdl = root_hub_port->constant.hdl;
    HUB_DRIVER_EXIT_CRITICAL();

    // Hub suspend state can be stale if disconnect occurred before the hub event was processed
    const hcd_port_state_t port_state = hcd_port_get_state(root_port_hdl);
    if (port_state != HCD_PORT_STATE_SUSPENDED && port_state != HCD_PORT_STATE_SUSPENDING) {
        return false;
    }

    return true;
}

esp_err_t hub_root_can_suspend(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);

    // TODO: Suspend/Resume API is currently available only for single host configuration.
    // Pick the first root port that is enabled
    root_hub_port_t *root_hub_port = &p_hub_driver_obj->root_hub_ports[0];
#if HCD_NUM_PORTS > 1
    if (!root_hub_port->constant.hdl) {
        root_hub_port = &p_hub_driver_obj->root_hub_ports[1];
    }
#endif
    assert(root_hub_port->constant.hdl);
    HUB_DRIVER_CHECK_FROM_CRIT(root_hub_port->dynamic.state == ROOT_PORT_STATE_ENABLED, ESP_ERR_NOT_ALLOWED);
    HUB_DRIVER_EXIT_CRITICAL();

    const hcd_port_state_t port_state = hcd_port_get_state(root_hub_port->constant.hdl);
    if (port_state == HCD_PORT_STATE_SUSPENDING) {
        // Root port is already issuing suspend command and is within a SUSPEND_ENTRY_MS timeout,
        // no need to issue the suspend command again
        return ESP_ERR_TIMEOUT;
    }

    return hcd_port_check_all_pipes_idle(root_hub_port->constant.hdl);
}

esp_err_t hub_root_can_resume(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);

    // TODO: Suspend/Resume API is currently available only for single host configuration.
    // Pick the first root port that is enabled
    root_hub_port_t *root_hub_port = &p_hub_driver_obj->root_hub_ports[0];
#if HCD_NUM_PORTS > 1
    if (!root_hub_port->constant.hdl) {
        root_hub_port = &p_hub_driver_obj->root_hub_ports[1];
    }
#endif
    assert(root_hub_port->constant.hdl);
    HUB_DRIVER_CHECK_FROM_CRIT(root_hub_port->dynamic.state == ROOT_PORT_STATE_SUSPENDED, ESP_ERR_NOT_ALLOWED);
    HUB_DRIVER_EXIT_CRITICAL();

    const hcd_port_state_t port_state = hcd_port_get_state(root_hub_port->constant.hdl);
    esp_err_t ret;
    switch (port_state) {
    case HCD_PORT_STATE_SUSPENDED:
        ret = ESP_OK;
        break;
    case HCD_PORT_STATE_RESUMING:
        // Root port is already issuing resume command and is within a RESUME_RECOVERY_MS or a RESUME_HOLD_MS timeout,
        // no need to issue the resume command again
        ret = ESP_ERR_TIMEOUT;
        break;
    default:
        // Port disconnected, in recovery, or otherwise not resumable
        ret = ESP_ERR_NOT_ALLOWED;
        break;
    }

    return ret;
}

esp_err_t hub_root_mark_suspend(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);

    // TODO: Suspend/Resume API is currently available only for single host configuration.
    // Pick the first root port that is enabled
    root_hub_port_t *root_hub_port = &p_hub_driver_obj->root_hub_ports[0];
    hub_flag_action_t action = HUB_DRIVER_ACTION_ROOT0_REQ;
#if HCD_NUM_PORTS > 1
    if (!root_hub_port->constant.hdl) {
        root_hub_port = &p_hub_driver_obj->root_hub_ports[1];
        action = HUB_DRIVER_ACTION_ROOT1_REQ;
    }
#endif
    assert(root_hub_port->constant.hdl);
    HUB_DRIVER_CHECK_FROM_CRIT(root_hub_port->dynamic.state == ROOT_PORT_STATE_ENABLED, ESP_ERR_NOT_ALLOWED);

    // Set port request to suspend
    root_hub_port->dynamic.reqs |= PORT_REQ_SUSPEND;
    p_hub_driver_obj->dynamic.flags.actions |= action;
    HUB_DRIVER_EXIT_CRITICAL();

    // Call processing callback
    p_hub_driver_obj->constant.proc_req_cb(USB_PROC_REQ_SOURCE_HUB, false, p_hub_driver_obj->constant.proc_req_cb_arg);
    return ESP_OK;
}

esp_err_t hub_root_mark_resume(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);

    // TODO: Suspend/Resume API is currently available only for single host configuration.
    // Pick the first root port that is enabled
    root_hub_port_t *root_hub_port = &p_hub_driver_obj->root_hub_ports[0];
    hub_flag_action_t action = HUB_DRIVER_ACTION_ROOT0_REQ;
#if HCD_NUM_PORTS > 1
    if (!root_hub_port->constant.hdl) {
        root_hub_port = &p_hub_driver_obj->root_hub_ports[1];
        action = HUB_DRIVER_ACTION_ROOT1_REQ;
    }
#endif
    assert(root_hub_port->constant.hdl);
    HUB_DRIVER_CHECK_FROM_CRIT(root_hub_port->dynamic.state == ROOT_PORT_STATE_SUSPENDED, ESP_ERR_NOT_ALLOWED);

    // Set port request to resume
    root_hub_port->dynamic.reqs |= PORT_REQ_RESUME;
    p_hub_driver_obj->dynamic.flags.actions |= action;
    HUB_DRIVER_EXIT_CRITICAL();

    // Call processing callback
    p_hub_driver_obj->constant.proc_req_cb(USB_PROC_REQ_SOURCE_HUB, false, p_hub_driver_obj->constant.proc_req_cb_arg);
    return ESP_OK;
}

#ifdef AUTO_PM_LIGHT_SLEEP

esp_err_t hub_root_mark_exit_light_sleep(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    // Return early, if the root port was not suspended from the light sleep callback (suspend event already delivered)
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj->dynamic.flags.light_sleep_auto_pm != 0, ESP_OK);
    // Root port suspended from the light sleep callback, deliver the suspend event
    p_hub_driver_obj->dynamic.flags.light_sleep_auto_pm = 0;

    // TODO: Suspend/Resume API is currently available only for single host configuration.
    // Pick the first root port that is enabled
    root_hub_port_t *root_hub_port = &p_hub_driver_obj->root_hub_ports[0];
    hub_flag_action_t action = HUB_DRIVER_ACTION_ROOT0_REQ;
#if HCD_NUM_PORTS > 1
    if (!root_hub_port->constant.hdl) {
        root_hub_port = &p_hub_driver_obj->root_hub_ports[1];
        action = HUB_DRIVER_ACTION_ROOT1_REQ;
    }
#endif
    assert(root_hub_port->constant.hdl);
    // Root port must be in suspended state
    // This state is a stale state taken when entering light sleep, port might have undergone reset or error,
    // but the usb host lib has not have a chance to run, thus to update the port state
    HUB_DRIVER_CHECK_FROM_CRIT(root_hub_port->dynamic.state == ROOT_PORT_STATE_SUSPENDED, ESP_ERR_NOT_ALLOWED);

    // Set port request to exit light sleep
    root_hub_port->dynamic.reqs |= PORT_REQ_EXIT_LIGHT_SLEEP;
    p_hub_driver_obj->dynamic.flags.actions |= action;
    HUB_DRIVER_EXIT_CRITICAL();

    // Call processing callback
    p_hub_driver_obj->constant.proc_req_cb(USB_PROC_REQ_SOURCE_HUB, false, p_hub_driver_obj->constant.proc_req_cb_arg);
    return ESP_OK;
}

esp_err_t hub_root_light_sleep_suspend_bus(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);

    root_hub_port_t *root_hub_port = &p_hub_driver_obj->root_hub_ports[0];
#if HCD_NUM_PORTS > 1
    if (!root_hub_port->constant.hdl) {
        root_hub_port = &p_hub_driver_obj->root_hub_ports[1];
    }
#endif
    assert(root_hub_port->constant.hdl);
    // Continue only when enabled; otherwise port is either already suspended, powered off or device not preset
    HUB_DRIVER_CHECK_FROM_CRIT(root_hub_port->dynamic.state == ROOT_PORT_STATE_ENABLED, ESP_OK);
    hcd_port_handle_t root_port_hdl = root_hub_port->constant.hdl;
    HUB_DRIVER_EXIT_CRITICAL();

    // Check the port state
    const hcd_port_state_t hcd_port_state = hcd_port_get_state(root_port_hdl);
    switch (hcd_port_state) {
    case HCD_PORT_STATE_SUSPENDED:      // Already suspended
    case HCD_PORT_STATE_SUSPENDING:     // Inside suspend entry delay, already suspending
    case HCD_PORT_STATE_NOT_POWERED:    // No suspend routine needed for not powered port
        // no further actions
        return ESP_OK;
    case HCD_PORT_STATE_ENABLED:
        // Continue with auto suspend from light sleep callback
        break;
    default:
        // In other state (port resetting, in recovery, resuming..) it does not make sense to continue
        // with the auto suspend sequence, the port state is not correct for the suspend
        return ESP_ERR_NOT_FINISHED;
    }

    ESP_RETURN_ON_ERROR(usbh_devs_halt_flush_all_sync(), HUB_DRIVER_TAG, "Devs halt/flush failed");
    ESP_RETURN_ON_ERROR(hcd_port_command(root_port_hdl, HCD_PORT_CMD_SUSPEND_LIGHT_SLEEP), HUB_DRIVER_TAG, "Port suspend cmd failed");

    HUB_DRIVER_ENTER_CRITICAL();
    p_hub_driver_obj->dynamic.flags.light_sleep_auto_pm = 1;
    root_hub_port->dynamic.state = ROOT_PORT_STATE_SUSPENDED;
    HUB_DRIVER_EXIT_CRITICAL();
    return ESP_OK;
}

#endif // AUTO_PM_LIGHT_SLEEP


esp_err_t hub_node_recycle(unsigned int node_uid)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    HUB_DRIVER_EXIT_CRITICAL();
    esp_err_t ret;

    dev_tree_node_t *dev_tree_node = dev_tree_node_get_by_uid(node_uid);
    HUB_DRIVER_CHECK(dev_tree_node != NULL, ESP_ERR_NOT_FOUND);

    if (dev_tree_node->parent == NULL) {
        // Root Hub Ports
        root_hub_port_t *root_hub_port = (root_hub_port_t *)hcd_port_get_context(dev_tree_node->root_port_hdl);
        HUB_DRIVER_CHECK(root_hub_port != NULL, ESP_ERR_NOT_FOUND);
        ret = root_port_recycle(root_hub_port);
    } else {
#if ENABLE_USB_HUBS
        ret = ext_hub_port_recycle(dev_tree_node->parent, dev_tree_node->port_num);
        if (ret != ESP_OK) {
            ESP_LOGE(HUB_DRIVER_TAG, "Ext hub port recycle error: %s", esp_err_to_name(ret));
        }
#else
        ESP_LOGW(HUB_DRIVER_TAG, "Recycling External Port is not available (External Hub support disabled)");
        ret = ESP_ERR_NOT_SUPPORTED;
#endif // ENABLE_USB_HUBS
    }

    if (ret == ESP_OK) {
        ESP_ERROR_CHECK(dev_tree_node_remove_by_parent(dev_tree_node->parent, dev_tree_node->port_num));
    }

    return ret;
}

esp_err_t hub_node_reset(unsigned int node_uid)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    HUB_DRIVER_EXIT_CRITICAL();
    esp_err_t ret;

    dev_tree_node_t *dev_tree_node = dev_tree_node_get_by_uid(node_uid);
    HUB_DRIVER_CHECK(dev_tree_node != NULL, ESP_ERR_NOT_FOUND);

    if (dev_tree_node->parent == NULL) {
        ret = hcd_port_command(dev_tree_node->root_port_hdl, HCD_PORT_CMD_RESET);
        if (ret != ESP_OK) {
            ESP_LOGE(HUB_DRIVER_TAG, "Failed to issue root port reset");
        } else {
            ret = dev_tree_node_reset_completed(NULL, dev_tree_node->port_num);
        }
    } else {
#if ENABLE_USB_HUBS
        ret = ext_hub_port_reset(dev_tree_node->parent, dev_tree_node->port_num);
        if (ret != ESP_OK) {
            ESP_LOGE(HUB_DRIVER_TAG, "Ext hub port reset error: %s", esp_err_to_name(ret));
        }
#else
        ESP_LOGW(HUB_DRIVER_TAG, "Resetting External Port is not available (External Hub support disabled)");
        ret = ESP_ERR_NOT_SUPPORTED;
#endif // ENABLE_USB_HUBS
    }
    return ret;
}

esp_err_t hub_node_active(unsigned int node_uid)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    HUB_DRIVER_EXIT_CRITICAL();
    esp_err_t ret;

    dev_tree_node_t *dev_tree_node = dev_tree_node_get_by_uid(node_uid);
    HUB_DRIVER_CHECK(dev_tree_node != NULL, ESP_ERR_NOT_FOUND);

    if (dev_tree_node->parent == NULL) {
        // Root port no need to be activated
        ret = ESP_OK;
    } else {
#if ENABLE_USB_HUBS
        // External Hub port
        ret = ext_hub_port_active(dev_tree_node->parent, dev_tree_node->port_num);
        if (ret != ESP_OK) {
            ESP_LOGE(HUB_DRIVER_TAG, "Ext hub port activation error: %s", esp_err_to_name(ret));
        }
#else
        ESP_LOGW(HUB_DRIVER_TAG, "Activating External Port is not available (External Hub support disabled)");
        ret = ESP_ERR_NOT_SUPPORTED;
#endif // ENABLE_USB_HUBS
    }
    return ret;
}

esp_err_t hub_node_disable(unsigned int node_uid)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    HUB_DRIVER_EXIT_CRITICAL();
    esp_err_t ret;

    dev_tree_node_t *dev_tree_node = dev_tree_node_get_by_uid(node_uid);
    HUB_DRIVER_CHECK(dev_tree_node != NULL, ESP_ERR_NOT_FOUND);

    if (dev_tree_node->parent == NULL) {
        root_hub_port_t *root_hub_port = (root_hub_port_t *)hcd_port_get_context(dev_tree_node->root_port_hdl);
        HUB_DRIVER_CHECK(root_hub_port != NULL, ESP_ERR_NOT_FOUND);
        ret = root_port_disable(root_hub_port);
    } else {
#if ENABLE_USB_HUBS
        // External Hub port
        ret = ext_hub_port_disable(dev_tree_node->parent, dev_tree_node->port_num);
#else
        ESP_LOGW(HUB_DRIVER_TAG, "Disabling External Port is not available (External Hub support disabled)");
        ret = ESP_ERR_NOT_SUPPORTED;
#endif // ENABLE_USB_HUBS
    }
    return ret;
}

esp_err_t hub_dev_new(uint8_t dev_addr)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    HUB_DRIVER_EXIT_CRITICAL();

    esp_err_t ret;
#if ENABLE_USB_HUBS
    ret = ext_hub_new_dev(dev_addr);
#else
    // Verify the device descriptor and if the bDeviceClass is a Hub class,
    // show the warning message, that Hub support feature is not enabled
    usb_device_handle_t dev_hdl = NULL;
    const usb_device_desc_t *device_desc = NULL;
    // Open device
    if (usbh_devs_open(dev_addr, &dev_hdl) == ESP_OK) {
        // Get Device Descriptor
        if (usbh_dev_get_desc(dev_hdl, &device_desc) == ESP_OK) {
            if (device_desc->bDeviceClass == USB_CLASS_HUB) {
                ESP_LOGW(HUB_DRIVER_TAG, "External Hubs support disabled, Hub device was not initialized");
            }
        }
        // Close device
        ESP_ERROR_CHECK(usbh_dev_close(dev_hdl));
    }
    // Nothing to do, while Hubs support is not enabled
    ret = ESP_ERR_NOT_SUPPORTED;
#endif // ENABLE_USB_HUBS
    return ret;
}

esp_err_t hub_dev_gone(uint8_t dev_addr)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    HUB_DRIVER_EXIT_CRITICAL();

    esp_err_t ret;
#if ENABLE_USB_HUBS
    ret = ext_hub_dev_gone(dev_addr);
#else
    // Nothing to do, while Hubs support is not enabled
    ret = ESP_ERR_NOT_SUPPORTED;
#endif // ENABLE_USB_HUBS
    return ret;
}

#if (ENABLE_USB_HUBS)
esp_err_t hub_notify_all_free(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    HUB_DRIVER_CHECK_FROM_CRIT(p_hub_driver_obj != NULL, ESP_ERR_INVALID_STATE);
    HUB_DRIVER_EXIT_CRITICAL();

    ext_hub_mark_all_free();

    return ESP_OK;
}
#endif // ENABLE_USB_HUBS

esp_err_t hub_process(void)
{
    HUB_DRIVER_ENTER_CRITICAL();
    uint32_t action_flags = p_hub_driver_obj->dynamic.flags.actions;
    p_hub_driver_obj->dynamic.flags.actions = HUB_DRIVER_ACTION_NONE;
    HUB_DRIVER_EXIT_CRITICAL();

    while (action_flags) {
#if ENABLE_USB_HUBS
        if (action_flags & HUB_DRIVER_ACTION_EXT_PORT) {
            ESP_ERROR_CHECK(ext_port_process());
        }
        if (action_flags & HUB_DRIVER_ACTION_EXT_HUB) {
            ESP_ERROR_CHECK(ext_hub_process());
        }
#endif // ENABLE_USB_HUBS
        if (action_flags & HUB_DRIVER_ACTION_FOLLOW) {      // SegAP
            hub_ext_follow();
        }
        if (action_flags & HUB_DRIVER_ACTION_ROOT0_EVENT) {
            root_port_handle_events(&p_hub_driver_obj->root_hub_ports[0]);
        }
        if (action_flags & HUB_DRIVER_ACTION_ROOT0_REQ) {
            root_port_req(&p_hub_driver_obj->root_hub_ports[0]);
        }
#if HCD_NUM_PORTS > 1
        if (action_flags & HUB_DRIVER_ACTION_ROOT1_EVENT) {
            root_port_handle_events(&p_hub_driver_obj->root_hub_ports[1]);
        }
        if (action_flags & HUB_DRIVER_ACTION_ROOT1_REQ) {
            root_port_req(&p_hub_driver_obj->root_hub_ports[1]);
        }
#endif // HCD_NUM_PORTS > 1
        HUB_DRIVER_ENTER_CRITICAL();
        action_flags = p_hub_driver_obj->dynamic.flags.actions;
        p_hub_driver_obj->dynamic.flags.actions = HUB_DRIVER_ACTION_NONE;
        HUB_DRIVER_EXIT_CRITICAL();
    }

    return ESP_OK;
}
