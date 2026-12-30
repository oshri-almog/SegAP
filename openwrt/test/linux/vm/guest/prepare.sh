#!/bin/bash
# Turns Debian's cloud image into the test machine, once: the disk is kept (../vm.py). It runs in the machine as systemd's boot
# command, with the internet and without the image's own services. Later runs have no internet.
#
# Like Raspberry Pi OS: NetworkManager for every connection, eth0 and wlan0 as names, no systemd-networkd and no resolved.
set -eux
export DEBIAN_FRONTEND=noninteractive PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root
ip link set lo up
ip link set eth0 up
ip addr add 10.0.2.15/24 dev eth0 # the network inside QEMU
ip route add default via 10.0.2.2
rm -f /etc/resolv.conf
echo nameserver 10.0.2.3 > /etc/resolv.conf

# What only costs time in a disk that is thrown away: syncing, manual pages, an initramfs made after every package.
echo force-unsafe-io > /etc/dpkg/dpkg.cfg.d/lab
echo 'path-exclude=/usr/share/man/*' >> /etc/dpkg/dpkg.cfg.d/lab
rm -f /var/lib/man-db/auto-update
sed -i 's/^update_initramfs=.*/update_initramfs=no/' /etc/initramfs-tools/update-initramfs.conf

# The packages are kept outside (/cache is in the volume), for the next time a disk is made.
mkdir -p /cache
mount -t 9p -o trans=virtio cache /cache
mkdir -p /cache/partial
printf 'Dir::Cache::archives "/cache";\nAPT::Keep-Downloaded-Packages "true";\nAPT::Sandbox::User "root";\n' > /etc/apt/apt.conf.d/99lab
apt-get -qq update
# shellcheck disable=SC2046 # a list
apt-get -qq install -y --no-install-recommends $(cat /lab/depends) network-manager wpasupplicant rfkill tcpdump iptables \
	ethtool curl openssl jq psmisc procps python3 socat bind9-dnsutils iputils-arping avahi-daemon openssh-server \
	chromium fonts-liberation2 fonts-dejavu-mono # the browser of guest/page.py
# For tests of neighbours: kept as packages, so that a test can install them without the internet.
later="ufw docker.io docker-cli dnsmasq modemmanager"
# shellcheck disable=SC2086 # a list
apt-get -qq install -y --no-install-recommends --download-only $later
mkdir -p /tmp/none/partial /var/cache/apt/archives/partial
# shellcheck disable=SC2086
apt-get install -y --no-install-recommends --print-uris -o Dir::Cache::archives=/tmp/none $later |
	sed -n "s/^'[^']*' \([^ ]*\.deb\) .*/\1/p" | while read -r f; do cp "/cache/$f" /var/cache/apt/archives/; done
ls /var/cache/apt/archives/docker.io_*.deb
rm /etc/apt/apt.conf.d/99lab

# Off for good: what Raspberry Pi OS doesn't have, and what would only disturb a test.
systemctl mask cloud-init-main.service cloud-init-local.service cloud-init-network.service cloud-init.service cloud-config.service \
	cloud-final.service systemd-networkd.service systemd-networkd.socket systemd-networkd-wait-online.service \
	unattended-upgrades.service apt-daily.timer apt-daily-upgrade.timer man-db.timer fstrim.timer e2scrub_all.timer \
	e2scrub_reap.service grub-common.service NetworkManager-wait-online.service serial-getty@hvc0.service
systemctl disable ssh.service # a test can start it
touch /etc/cloud/cloud-init.disabled
apt-get -qq purge -y systemd-resolved # its resolvconf and its link /etc/resolv.conf would get in NetworkManager's way
rm -rf /etc/netplan /etc/resolv.conf

mkdir -p /etc/NetworkManager/conf.d
printf '[main]\ndns=default\n[connectivity]\nenabled=false\n' > /etc/NetworkManager/conf.d/10-lab.conf
# As on a fresh Raspberry Pi OS: one wired profile, bound to no adapter.
cat > /etc/NetworkManager/system-connections/wired.nmconnection <<'END'
[connection]
id=Wired connection 1
uuid=00000000-0000-4000-8000-000000000001
type=ethernet
autoconnect-priority=-999
[ipv4]
method=auto
[ipv6]
method=disabled
END
chmod 600 /etc/NetworkManager/system-connections/*.nmconnection

echo 'options mac80211_hwsim radios=0' > /etc/modprobe.d/lab.conf # boot.sh makes them one by one
echo pi-lab > /etc/hostname
echo '127.0.1.1 pi-lab' >> /etc/hosts
passwd -d root
mkdir -p /lab
cat > /etc/systemd/system/lab.service <<'END'
[Unit]
Description=The lab: radios, cables and hosts around the machine
DefaultDependencies=no
After=local-fs.target systemd-udevd.service systemd-modules-load.service
Before=network-pre.target NetworkManager.service wpa_supplicant.service
Wants=network-pre.target
[Service]
Type=oneshot
RemainAfterExit=yes
KillMode=none
ExecStartPre=/bin/sh -c 'modprobe 9pnet_virtio; mountpoint -q /lab || mount -t 9p -o trans=virtio,ro lab /lab'
ExecStart=/bin/bash /lab/guest/boot.sh
TimeoutStartSec=240
[Install]
WantedBy=multi-user.target
END
cat > /etc/systemd/system/lab-agent.service <<'END'
[Unit]
Description=Runs the driver's commands
After=lab.service NetworkManager.service segap.service
[Service]
ExecStart=/usr/bin/python3 -u /lab/guest/agent.py
Restart=always
RestartSec=1
KillMode=process
OOMScoreAdjust=-1000
[Install]
WantedBy=multi-user.target
END
systemctl enable lab.service lab-agent.service

# The machine is started from a copy of its kernel and a small initramfs outside the disk. The drivers of the disk and the
# console are loaded first: on a busy PC they took longer than the 30 seconds that Debian waits for a disk.
kernel=$(basename /boot/vmlinuz-*)
ls "/lib/modules/${kernel#vmlinuz-}"/kernel/drivers/net/wireless/virtual/mac80211_hwsim.ko*
printf 'virtio_pci\nvirtio_console\nvirtio_blk\ncrc32c_intel\ncrc32c_generic\next4\n' >> /etc/initramfs-tools/modules
echo 'MODULES=list' > /etc/initramfs-tools/conf.d/lab
mkinitramfs -d /etc/initramfs-tools -o /cache/initrd "${kernel#vmlinuz-}"
cp "/boot/$kernel" /cache/vmlinuz
umount /cache

rm -f /etc/dpkg/dpkg.cfg.d/lab /var/lib/systemd/random-seed
: > /etc/machine-id
rm -rf /var/log/journal/*
sync
fstrim / || true
echo THE DISK IS READY
