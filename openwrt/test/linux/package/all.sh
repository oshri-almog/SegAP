#!/bin/sh
# All tests one after the other in one container, for a build PC on which containers are scarce. The options are those of
# systemd.sh. The results: segapd/dist/pi-test/*.log.
cd "$(dirname "$0")" || exit
D=../../../segapd/dist/pi-test
rm -f $D/*.log
bash folders.sh > $D/folders.log 2>&1
bash package.sh > $D/package.log 2>&1
bash installer.sh > $D/installer.log 2>&1
bash upgrade.sh "$@" > $D/upgrade.log 2>&1
exec bash systemd.sh
