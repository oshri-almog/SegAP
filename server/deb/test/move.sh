#!/usr/bin/env bash
# The whole move on one PC: this source tree's Docker installation (project mgmtdeb-old, the real docker-compose.yml) with
# simulated devices -> export.sh -> "segap-mgmt import" in a container with systemd as the board -> everyday use -> back to
# Docker. Tailscale is real, with a control server of its own (headscale) that no other network knows. Nothing of another
# Docker project is touched, and all it made is removed at the end. README.md says how to make what it needs:
#
#   bash move.sh SIM TAILSCALE    SIM: folder with sim.mjs (the simulated device as one file)
#                                 TAILSCALE: folder with the programs tailscaled and tailscale
#   BOARD_IMAGE (segap-mgmt-deb-test), HEADSCALE_IMAGE (headscale/headscale:0.25.1), KEEP=1: leaves it all running
set -euo pipefail
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'
SIM=${1:?"usage: bash move.sh SIM TAILSCALE"} TAILSCALE=${2:?"usage: bash move.sh SIM TAILSCALE"}
path() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
HERE=$(path "$(cd "$(dirname "$0")" && pwd)")
SERVER=$(path "$(cd "$(dirname "$0")/../.." && pwd)") REPO=$(path "$(cd "$(dirname "$0")/../../.." && pwd)")
P=mgmtdeb-old
export HEADSCALE_IMAGE=${HEADSCALE_IMAGE:-headscale/headscale:0.25.1}
WORK=$(path "$(mktemp -d)") && export WORK
PW=made-up-Password-1
LOG=$SERVER/deb/dist/test/move.log
mkdir -p "$SERVER/deb/dist/test"

compose() { docker compose -p $P --env-file "$WORK/env" -f "$SERVER/docker-compose.yml" -f "$HERE/move-compose.yml" "$@"; }
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: got '$2', not '$3'"; fi; }
has() { case $2 in *"$3"*) ok "$1" ;; *) bad "$1: no '$3' in: ${2: -600}" ;; esac; }
section() { echo; echo "== $*"; }
until_() { local s=$1; shift; for _ in $(seq "$s"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }
state() { docker inspect --format '{{.State.Running}}' "$P-$1-1" | tr -d '\r'; }
field() { node -pe 'let v=JSON.parse(require("fs").readFileSync(0,"utf8"));for(const k of process.argv[1].split("."))v=v?.[k];typeof v==="object"?JSON.stringify(v):String(v)' "$1" 2>/dev/null || echo "no answer"; }
old_ctl() { docker exec -i $P-server-1 node api/dist/tools/mgmtctl.js "$1"; }
old_api() { docker exec -i -e DO="$1" -e AT=127.0.0.1:8080 -e PW=$PW -e UNIT_LOGIN="${2:-}" $P-server-1 node --input-type=module - <"$HERE/move-api.mjs"; }
old_ts() { docker exec $P-tailscale-1 tailscale "$@"; }
healthy() { docker exec $P-server-1 wget -qO- http://127.0.0.1:8080/healthz; }
board() { docker exec -e KEY="$KEY" -e IP="$IP" -e PW=$PW mgmtdeb-board bash /src/server/deb/test/move-board.sh "$@" || true; }
sims() { for n in 1 2 3; do docker "$1" mgmtdeb-sim-$n >/dev/null; done; }
all_online() { [ "$(old_api look | field online)" = 3 ]; }
cleanup() {
	trap - EXIT
	[ -z "${KEEP:-}" ] || { echo "left running; env file: $WORK/env"; return; }
	docker rm -f mgmtdeb-sim-1 mgmtdeb-sim-2 mgmtdeb-sim-3 mgmtdeb-board >/dev/null 2>&1 || true
	compose down -v --remove-orphans >/dev/null 2>&1 || true
	rm -rf -- "${WORK:?}"
}

run() {
	section "the old server: Docker, as docker-compose.yml has it"
	mkdir "$WORK/headscale" "$WORK/sims"
	cat >"$WORK/headscale/config.yaml" <<'END'
server_url: http://mgmtdeb-control:8888
listen_addr: 0.0.0.0:8888
metrics_listen_addr: 127.0.0.1:9099
grpc_listen_addr: 127.0.0.1:50443
noise: { private_key_path: /var/lib/headscale/noise.key }
prefixes: { v4: 100.64.0.0/10, v6: "fd7a:115c:a1e0::/48", allocation: sequential }
derp:
  server: { enabled: true, region_id: 999, region_code: test, region_name: test, stun_listen_addr: "0.0.0.0:3478", private_key_path: /var/lib/headscale/derp.key, automatically_add_embedded_derp_region: true, ipv4: 127.0.0.1 }
  urls: []
  paths: []
  auto_update_enabled: false
disable_check_updates: true
ephemeral_node_inactivity_timeout: 30m
database: { type: sqlite, sqlite: { path: /var/lib/headscale/db.sqlite } }
log: { format: text, level: warn }
policy: { mode: file, path: "" }
dns: { magic_dns: true, base_domain: example.ts.net, nameservers: { global: [127.0.0.1] } }
unix_socket: /var/run/headscale/headscale.sock
unix_socket_permission: "0770"
END
	# made up for this test, and only in this project's containers
	env_file() {
		printf 'POSTGRES_PASSWORD=test-only\nMGMT_SECRET_KEY=%s\nMGMT_PUBLIC_URL=https://segap-mgmt.example.ts.net\nMGMT_SERVER_NAME=Old server\nTS_AUTHKEY=%s\nTS_EXTRA_ARGS=--login-server=http://mgmtdeb-control:8888\n' "$SECRET" "$1" >"$WORK/env"
	}
	SECRET=$(head -c 32 /dev/urandom | base64)
	env_file ''
	compose up -d --no-build control >/dev/null 2>&1
	hs() { docker exec mgmtdeb-control headscale "$@"; }
	until_ 30 hs users list || { docker logs mgmtdeb-control 2>&1 | tail; bad "the control server"; return; }
	hs users create test >/dev/null 2>&1
	KEY=$(hs preauthkeys create --user test --reusable --expiration 24h 2>/dev/null | tail -n 1 | tr -d '\r')
	env_file "$KEY"
	compose up -d --no-build >"$WORK/up" 2>&1 || { tail "$WORK/up"; bad "it starts"; return; }
	if until_ 90 healthy; then ok "the server runs"; else docker logs $P-server-1 2>&1 | tail -n 20; bad "the server runs"; return; fi
	until_ 60 old_ts ip -4 || { docker logs $P-tailscale-1 2>&1 | tail -n 20; }
	IP=$(old_ts ip -4 | tr -d '\r')
	has "its Tailscale is logged in" "$IP" "100.64."
	s=$(old_ctl status </dev/null)
	echo "     $s"
	is "mgmtctl in Docker: status" "$(echo "$s" | field install) $(echo "$s" | field server.state) $(echo "$s" | field needsFirstAdmin) $(echo "$s" | field tailscale.state)" "docker ok true Running"
	is "  address" "$(old_ctl address </dev/null | field url)" https://segap-mgmt.example.ts.net
	is "  first-admin" "$(echo "{\"username\":\"anna\",\"password\":\"$PW\"}" | old_ctl first-admin)" '{"ok":true,"username":"anna"}'
	has "  backup says that pg_dump isn't there" "$(echo '{"dir":"/tmp"}' | old_ctl backup || true)" "pg_dump isn't in the server's container. On the Docker host: docker compose exec -T db pg_dump"
	codes=$(old_api seed)
	n=0
	for what in "--stations 3 --fw 1.9.0" "--platform openwrt" "--platform linux"; do
		n=$((n + 1))
		# shellcheck disable=SC2086
		docker run -d --name mgmtdeb-sim-$n --network "container:$P-netns-1" --memory=150m -v "$(path "$SIM"):/sim:ro" -v "$WORK/sims:/state" node:22-alpine \
			node /sim/sim.mjs --server http://127.0.0.1:8080 --code "$(echo "$codes" | field codes.$((n - 1)))" --state /state/sim-$n.json --interval 5 $what >/dev/null
	done
	if until_ 60 all_online; then ok "three simulated devices"; else for n in 1 2 3; do docker logs mgmtdeb-sim-$n 2>&1 | tail -n 5; done; bad "three simulated devices"; fi
	sleep 30
	echo "     $(old_api look yes)"

	docker run -d --name mgmtdeb-board --hostname board --network ${P}_default --memory=1500m --cgroupns=private --cap-add SYS_ADMIN --cap-add NET_ADMIN --cap-add BPF --cap-add PERFMON \
		--security-opt apparmor=unconfined --security-opt seccomp=unconfined --security-opt writable-cgroups=true --tmpfs /run \
		-v "$REPO:/src:ro" -v "$(path "$TAILSCALE"):/opt/tailscale:ro" -v "$(path "$SIM"):/sim:ro" "${BOARD_IMAGE:-segap-mgmt-deb-test}" /sbin/init >/dev/null
	board install

	section "export.sh --rehearsal"
	(cd "$WORK" && bash "$SERVER/tools/move/export.sh" --rehearsal --project $P -o "$WORK/r.tar") >"$WORK/out" 2>&1 && ok "it ends well" || bad "it ends well: $(tail -n 5 "$WORK/out")"
	sed 's/^/     /' "$WORK/out" | sed "s#$WORK#...#g"
	is "the old server ran on" "$(state server) $(state tshelper) $(state tailscale) $(state db) $(old_api look | field online)" "true true true true 3"
	to_board "$WORK/r.tar"
	board rehearsal
	is "the old server still has its devices" "$(old_api look | field online)" 3

	section "export.sh --final"
	(cd "$WORK" && bash "$SERVER/tools/move/export.sh" --final --yes --project $P -o "$WORK/f.tar") >"$WORK/out" 2>&1 && ok "it ends well" || bad "it ends well: $(tail -n 5 "$WORK/out")"
	sed 's/^/     /' "$WORK/out" | sed "s#$WORK#...#g"
	is "stopped, except the database" "$(state server) $(state tshelper) $(state tailscale) $(state db)" "false false false true"
	sims stop
	to_board "$WORK/f.tar"
	docker start $P-tailscale-1 >/dev/null; until_ 60 old_ts ip -4
	board refused
	docker stop $P-tailscale-1 >/dev/null
	board final
	is "one machine of this name in the Tailscale network, as before" "$(hs nodes list -o json 2>/dev/null | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).map((n)=>n.given_name).sort().join()')" "board,segap-mgmt"
	for n in 1 2 3; do docker cp -q "$WORK/sims/sim-$n.json" mgmtdeb-board:/root/; done
	board devices
	board tailnet
	board everyday
	board off

	section "back to Docker, with the command that export.sh printed"
	back=$(sed -n 's/^ *\(docker compose -p .* start .*\)/\1/p' "$WORK/out")
	is "the command" "$back" "docker compose -p $P start tailscale tshelper server"
	(cd "$WORK" && $back >/dev/null 2>&1) && ok "  it works" || bad "  it works"
	if until_ 90 healthy; then ok "the old server runs"; else bad "the old server runs"; fi
	until_ 60 old_ts ip -4
	is "  with its address" "$(old_ts ip -4 | tr -d '\r')" "$IP"
	sims start
	if until_ 60 all_online; then ok "  its devices are back"; else bad "  its devices are back"; fi
	is "  and its data" "$(old_api look | field sites)" '["before the move"]'
	board twice
	is "the old server wasn't disturbed" "$(old_ts ip -4 | tr -d '\r') $(old_api look | field online)" "$IP 3"

	section "secrets in logs"
	all=$(docker exec mgmtdeb-board journalctl --no-pager -o cat; docker logs $P-server-1 2>&1)
	case $all in *"$SECRET"* | *"$PW"* | *madeUpForThisTest*) bad "a key or a password is in a log" ;; *) ok "no key and no password" ;; esac
}
# to_board <file>: as scp would, and the counts in it for the comparison
to_board() {
	docker cp -q "$1" mgmtdeb-board:/root/move.tar
	docker exec mgmtdeb-board sh -c 'chown root:root /root/move.tar; tar -xOf /root/move.tar counts.tsv >/root/counts.tsv'
	rm -f "$1"
}

KEY='' IP=''
trap cleanup EXIT
trap 'exit 130' INT TERM
set +e
run 2>&1 | tee "$LOG"
echo
if ! grep -q '^FAIL' "$LOG" && grep -q '== secrets in logs' "$LOG"; then echo "ALL GOOD: $(grep -c '^ok' "$LOG") checks" | tee -a "$LOG"; else echo "$(grep -c '^FAIL' "$LOG") FAILED" | tee -a "$LOG"; exit 1; fi
