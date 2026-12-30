#!/bin/bash
# Docker beside SegAP: installed while SegAP runs, and running when SegAP starts. Containers and SegAP's devices all keep their
# internet, and don't reach each other; after SegAP's stop Docker's rules and its routing are as before.
# limit: 700
. /lab/guest/lib.sh
C=$(config '{}' "$(network 1 first-password)")
works() { [ "$(get c1 198.51.100.10 2)" = "inet 203.0.113.2" ]; }
# box: a container of the lab's own busybox, which serves a page on port 8080 of the Pi.
box() {
	mkdir -p /tmp/box/bin /tmp/box/www /tmp/box/etc; echo box > /tmp/box/www/index.html
	cp "$(command -v busybox)" /tmp/box/bin/
	for l in $(ldd "$(command -v busybox)" | grep -o '/[^ ]*'); do mkdir -p "/tmp/box$(dirname "$l")"; cp -L "$l" "/tmp/box$l"; done
	tar -C /tmp/box -c . | docker import - box > /dev/null
	docker run -d --name web --restart always -p 8080:80 box /bin/busybox httpd -f -h /www > /dev/null
}
inside() { docker exec web /bin/busybox "$@"; }
all_well() { # <when>
	yes_ "$1: a device has the internet" until_ 30 works
	is "$1: a container too" "$(inside wget -T 4 -q -O - http://198.51.100.10/)" "inet 203.0.113.2"
	is "$1: the home reaches its published port" "$(in_ nas curl -s -m 4 "http://$(own_ip eth0):8080/")" box
	no_ "$1: a guest doesn't reach the container" get c1 "$(docker inspect -f '{{.NetworkSettings.IPAddress}}' web)"
	no_ "$1: nor by the Pi's port" in_ c1 curl -s -m 4 http://10.99.1.1:8080/
	no_ "$1: nor by the Pi's home address" in_ c1 curl -s -m 4 "http://$(own_ip eth0):8080/"
	no_ "$1: a container doesn't reach a guest" inside ping -c 2 -W 1 "$(addr c1)"
	no_ "$1: nor the Pi's side of its network" inside ping -c 2 -W 1 10.99.1.1
}
case $PHASE in
1)
	until_ 20 online || fail "the Pi has no connection"
	yes_ "a network runs" setup "$C" "$PLATFORM"
	yes_ "a device joins" join c1 first-password
	settled
	apt-get install -y --no-download --no-install-recommends docker.io docker-cli > /run/lab/apt.log 2>&1 || fail "docker can't be installed: $(tail -n 2 /run/lab/apt.log)"
	yes_ "Docker runs" until_ 60 docker info
	yes_ "and a container" box
	all_well "Docker came later"
	systemctl restart docker; until_ 30 inside true
	all_well "Docker started anew"
	reboot_ ;;
2)
	yes_ "after a restart of the Pi both run" until_ 90 eval 'ap_up 2g && inside true'
	yes_ "a device joins" join c1 first-password
	all_well "both started with the Pi"
	settled
	yes_ "SegAP stops" ctl stop
	leave c1; sleep 3
	is "routing stays on for Docker" "$(cat /proc/sys/net/ipv4/ip_forward)" 1
	is "the container still has the internet" "$(inside wget -T 4 -q -O - http://198.51.100.10/)" "inet 203.0.113.2"
	snapshot $T/before
	yes_ "SegAP starts beside Docker" ctl start
	yes_ "a device joins again" join c1 first-password
	all_well "Docker was first"
	settled
	yes_ "SegAP stops again" ctl stop
	leave c1; sleep 5
	snapshot $T/after
	same "everything is as before, Docker's rules too" $T/before $T/after ;;
esac
end
