#!/bin/sh
# console.sh: the board console on a real pseudo-terminal, in alpine:3.17 with lua-eco from build-eco.sh's volume
# and socat. A fake HaLowRouter console (log lines, "ERR unknown command" for the leading newline, a JSON status,
# "OK saved, rebooting" for config set) sits behind /dev/ttyACM7. console.lua runs twice: with lua-eco's termios
# module, then with BusyBox stty only (the two ways segap-lite sets the tty up). Then relay.lua: node.http through a
# fake via unit's tunnel and a firmware image uploaded through it (HaLowRouter 1.10).
#   docker run --rm -v segap-lite-eco:/eco:ro -v <openwrt/test>:/segap-test:ro -v <segap-lite/src>:/lite-src:ro \
#     alpine:3.17 sh /segap-test/lite/console.sh
set -u
apk add -q socat >/dev/null 2>&1 || { apk update -q >/dev/null 2>&1; apk add -q socat >/dev/null; }
cp -a /eco/root/usr/local/. /usr/local/
export LD_LIBRARY_PATH=/eco/lib
cat > /tmp/board.sh <<'EOF'
#!/bin/sh
# A HaLowRouter console: answers per line, with log lines around the answers.
while IFS= read -r line; do
	line=$(printf '%s' "$line" | tr -d '\r')
	echo "$line" >> /tmp/board-commands.log
	echo "I (1234) wifi: some log line"
	case "$line" in
	status) echo '{"sys":{"fw":"1.8.1","hostname":"rc32-test","board":"xiao","caps":{"usb_modes":["lan","wan"]}},"usb":{"mode":"lan","link":true},"halow":{"mode":"ap"},"lans":[]}' ;;
	config) echo '{"usb":{"mode":"lan"},"sys":{"hostname":"rc32-test","admin_pass":""}}' ;;
	"config set "*) echo "OK saved, rebooting" ;;
	*) echo "ERR unknown command" ;;
	esac
done
EOF
chmod 755 /tmp/board.sh
socat PTY,link=/dev/ttyACM7,raw,echo=0 EXEC:/tmp/board.sh,pty,raw,echo=0 &
sleep 1
rc=0
cp /eco/extra/termios.so /usr/local/lib/lua/5.3/eco/termios.so
/usr/local/bin/eco /segap-test/lite/console.lua /lite-src termios || rc=1
rm -f /usr/local/lib/lua/5.3/eco/termios.so /tmp/board-commands.log
stty -F /dev/ttyACM7 sane 2>/dev/null
/usr/local/bin/eco /segap-test/lite/console.lua /lite-src stty || rc=1
/usr/local/bin/eco /segap-test/lite/relay.lua /lite-src || rc=1
exit $rc
