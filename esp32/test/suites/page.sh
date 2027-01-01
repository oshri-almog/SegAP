# The setup page: it can be packed
t_page() {
    mkdir -p "$OUT/page" && python3 $C/segap_web/pack.py $C/segap_web/page/index.html "$OUT/page/page_data.c" && echo "page: packed, $(wc -c <"$OUT/page/page_data.c") bytes of C"
}
