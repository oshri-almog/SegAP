# The configuration and the plan
t_config() { plain config "" $C/segap/src/{config_rules,config_store,text}.[ch]; }
t_config_power() {
    plain config_power "-DLFS_NO_DEBUG -DLFS_NO_WARN -DLFS_NO_ERROR" $C/segap/src/{config_rules,config_store,text}.[ch] "$M"/joltwallet__littlefs/src/littlefs/{lfs,lfs_util}.[ch]
}
