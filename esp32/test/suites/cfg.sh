# The configuration and the plan
CFG="$C/segap/src/config_rules.c $C/segap/src/config_rules.h $C/segap/src/config_doc.h $C/segap/src/config_store.c $C/segap/src/config_store.h $C/segap/src/channels.c $C/segap/src/channels.h $C/segap/src/channels_table.h $C/segap/src/text.c $C/segap/src/text.h"
PLAN="$C/segap/src/plan_build.c $C/segap/src/plan_build.h $C/segap/include/. test/fake_config/."
t_config() { plain config "" $CFG; }
t_config_power() { plain config_power "-DLFS_NO_DEBUG -DLFS_NO_WARN -DLFS_NO_ERROR" $CFG "$M"/joltwallet__littlefs/src/littlefs/{lfs,lfs_util}.[ch]; }
t_plan() { plain plan "" $CFG $PLAN; }
t_config_api() {
    local d=$OUT/config_api
    rm -rf "$d"; mkdir -p "$d"
    cp -r $C/segap/src/*.h $C/segap/src/{config,config_rules,config_store,channels,text,plan,plan_build}.c $C/segap/include/. test/fake_config/. test/test_config_api.c "$J"/cJSON.[ch] "$d/" || return 1
    (cd "$d" && mv config.c config.inc && mv plan.c plan.inc && : >sdkconfig.h && gcc $F -DCONFIG_ML_SUBNET_ROUTER=1 -DCFG_DIR='"./"' -I . ./*.c -lm -o t && timeout 300 ./t)
}
