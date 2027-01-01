# Shared by the tests in this folder: only for a throw-away container.
# shellcheck shell=bash
[ -e /.dockerenv ] || [ -e /segap-mgmt-test ] || { echo "only in a throw-away container" >&2; exit 1; }
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DEB=$(dirname "$HERE")
A=$(head -n 1 "$DEB/VERSION" | tr -d ' \r\n')
B=0.9.9-1 # a made-up later version
U=segapmanaguser
failed=0
ok() { echo "ok   $*"; }
bad() { echo "FAIL $*"; failed=$((failed + 1)); }
is() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: got '$2', not '$3'"; fi; }
has() { case $2 in *"$3"*) ok "$1" ;; *) bad "$1: no '$3' in: $(printf '%s' "$2" | tail -c 600)" ;; esac; }
hasnt() { case $2 in *"$3"*) bad "$1: '$3' is in it" ;; *) ok "$1" ;; esac; }
yes_() { w=$1; shift; if "$@" >/tmp/out 2>&1; then ok "$w"; else bad "$w (exit code $?): $(tail -c 900 /tmp/out)"; fi; }
no_() { w=$1; shift; if "$@" >/tmp/out 2>&1; then bad "$w: it worked: $(tail -c 300 /tmp/out)"; else ok "$w"; fi; }
says() { has "$1" "$(cat /tmp/out)" "$2"; }
section() { echo; echo "== $* ($(cut -d. -f1 /proc/uptime) s)"; }
now() { cut -d. -f1 /proc/uptime; }
until_() { # <seconds> <command...>
	s=$1; shift
	for _ in $(seq "$s"); do "$@" >/dev/null 2>&1 && return 0; sleep 1; done
	return 1
}
prop() { systemctl show -P "$1" "$2"; }
on() { systemctl is-active "$1" 2>/dev/null | head -n 1; }
journal() { journalctl -o cat --no-pager -u "$1"; }
healthy() { curl -fs -m 5 -o /dev/null http://127.0.0.77:8080/healthz; }
json() { node -e 'let v=JSON.parse(require("fs").readFileSync(0,"utf8"));for(const k of process.argv[1].split("."))v=v?.[k];console.log(v===undefined?"":typeof v==="object"?JSON.stringify(v):v)' "$1"; }
ctl() { /usr/lib/segap-mgmt/ctl "$@"; }
# db <statement>: as the superuser, in the server's database
db() { (cd /; runuser -u postgres -- psql -XqAt -p "$(sed -n 's/^port *= *\([0-9]*\).*/\1/p' /etc/postgresql/17/segap/postgresql.conf)" -d "${DB:-segap}" -c "$1"); }
databases() { DB=postgres db "select string_agg(datname, ' ' order by datname) from pg_database where not datistemplate"; }
as() { setpriv --reuid "$1" --regid "$(id -gn "$1")" --init-groups "${@:2}"; }

# only_there: what NodeSource and Timescale have beside the packages they are there for
only_there() {
	apt-get indextargets --format '$(CREATED_BY) $(SITE) $(FILENAME)' | awk '$1 == "Packages" && /nodesource|packagecloud/ { print $3 }' |
		while read -r l; do /usr/lib/apt/apt-helper cat-file "$l" | sed -n 's/^Package: //p'; done |
		sort -u | grep -vxE 'nodejs|timescaledb-2-postgresql-17|timescaledb-2-loader-postgresql-17'
}
# supplied <package...>: those that apt would take from one of the two
supplied() {
	apt-cache policy "$@" | awk '
		/^[^ ]/ { name = $1; sub(/:$/, "", name); want = ""; here = 0; next }
		$1 == "Candidate:" { want = $2; next }
		/^ (\*\*\*|   ) [^ ]/ { v = $1 == "***" ? $2 : $1; here = v == want; next }
		here && /nodesource|packagecloud/ { print name }' | sort -u | xargs
}

# The API as the page uses it; the cookies of each user in a file of their own.
api() { # <cookie file> <method> <path> [body]
	curl -s -m 20 -b "$1" -c "$1" -X "$2" -H 'x-requested-with: segap-ui' -H 'x-forwarded-proto: https' ${4:+-H 'content-type: application/json' -d "$4"} "http://127.0.0.77:8080/api/v1$3"
}
# The cookie is for https only, and curl would throw it away: it goes into the file by hand.
login() { # <cookie file> <user> <password>: the HTTP code
	rm -f "$1"
	curl -s -o /tmp/login.out -D /tmp/login.head -w '%{http_code}\n' -H 'x-requested-with: segap-ui' -H 'content-type: application/json' \
		-d "{\"username\":\"$2\",\"password\":\"$3\"}" http://127.0.0.77:8080/api/v1/auth/login
	tr -d '\r' </tmp/login.head | sed -n 's/^set-cookie: \(segap_sid\)=\([^;]*\);.*/127.0.0.77\tFALSE\t\/\tFALSE\t0\t\1\t\2/Ip' >"$1"
}
me() { api "$1" GET /auth/me | json user.username; }

# The package under another version, with one more change to the database.
later_version() { # <file of version A> <file to write> [<more sql>]
	rm -rf /tmp/later
	dpkg-deb -R "$1" /tmp/later
	sed -i "s/^Version: .*/Version: $B/" /tmp/later/DEBIAN/control
	echo "${3:-CREATE TABLE later_version (n int); INSERT INTO later_version VALUES (1);}" >/tmp/later/usr/lib/segap-mgmt/app/api/migrations/900_later.sql
	dpkg-deb --root-owner-group -Znone -b /tmp/later "$2" >/dev/null
}
