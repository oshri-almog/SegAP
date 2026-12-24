-- GL's /rpc argument check for the "segap" object (Applications -> SegAP). The configs, passwords and the
-- enrollment link don't fit GL's default string pattern, so every method checks its own arguments
-- (/usr/lib/oui-httpd/rpc/segap) and segapd validates the config before applying it.
return {
    get_status = true, config_get = true, apply = true, confirm = true, start = true, stop = true,
    enroll = true, mgmt_connect = true, mgmt_disconnect = true, mgmt_remove = true,
    upgrade_status = true, upgrade_releases = true, upgrade_release = true
}
