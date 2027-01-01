# The setup page (node; in WSL the one of Windows will do)
page_node() { local n; n=$(command -v node || command -v node.exe || echo "/mnt/c/Program Files/nodejs/node.exe"); "$n" "$@"; }
# It can be packed, what it makes of a configuration, and whether the device's rules accept every one of these documents
t_page() {
    local d=$OUT/page R=$C/segap/src
    rm -rf "$d"; mkdir -p "$d"
    python3 $C/segap_web/pack.py $C/segap_web/page/index.html "$d/page_data.c" && echo "page: packed, $(wc -c <"$d/page_data.c") bytes of C" || return 1
    page_node test/page/docs.js >"$d/docs.jsonl" || return 1
    grep -q cfg_ability_t $R/config_rules.h || { echo "page's documents: not through the device's rules, they are still those of 0.2"; return 0; }
    cp $R/{config_rules,channels,text,config_store}.[ch] $(ls $R/{config_doc,channels_table}.h 2>/dev/null) test/page/rules.c "$J"/cJSON.[ch] "$d/" || return 1
    (cd "$d" && rm page_data.c && gcc $F -I . ./*.c -lm -o rules && ./rules docs.jsonl)
}
# In a real browser, without a window: every page at 320 and 1100 px, every field, the change on trial. About 2 minutes
t_page_browser() { page_node test/page/browser.js; }
