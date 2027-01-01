# The page's server
t_web() { plain web "" $C/segap_web/src/{web_rules,web_doc}.[ch]; }
t_web_server() { OUT=$OUT/web_server IDF=$IDF/components sh test/test_web_server.sh; }
