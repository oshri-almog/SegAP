/*
 * The SegAP configuration (config.json) for the editors: reading, editing rules and checks. It lives in the shared
 * package (shared/src/segapConfig.ts), where the server's config sets use the same; ESP32 devices: esp32Config.ts there.
 */
export type {
  WifiMode, MacMode, EngineMode, UsbLinkMode, PhoneGroup, StaticLease, HotspotSettings, HotspotProfile, UsbLink,
  PhoneConfig,
} from "@segap/shared";
export {
  effectiveBands, usbUplinks, CHANNELS_24GHZ, CHANNELS_5GHZ, TX_POWERS, MAX_GROUPS, MAX_CLIENTS, MAX_USB_LINKS,
  MAGIC_DNS, RC32_LAN_OCTETS, ENGINE_MODES, readGroup, readUsbLink, readPhoneConfig, isMasked, asProfile,
  withSettingsOf, syncedProfiles, nextProfileId, saveProfile, addProfile, deleteProfile, nextGroupId, nextUsbLinkId,
  suggestNewGroup, suggestUsbLink, withoutGroup, withoutLink, syncDhcpRange, networkName, linkLabel, linkCidr,
  validateSsid, ssidBytes, validatePassword, validateProfileName, validateGroup, isUsbIface, validateConfig, validateRemoteSubnet,
  validateUsbLinks, usbWarnings, uplinkProblem, storageProblem, validateRouterConfig, allProblems,
} from "@segap/shared";
