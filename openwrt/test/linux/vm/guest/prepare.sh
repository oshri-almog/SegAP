#!/bin/bash
# Turns Debian's cloud image into the test machine, once: the disk is kept (../vm.py). It runs in the machine, started by
# cloud-init, with the internet. Later runs have none.
#
# Like Raspberry Pi OS: NetworkManager for every connection, eth0 and wlan0 as names, no systemd-networkd and no resolved.
set -eux
export DEBIAN_FRONTEND=noninteractive
rm -f /etc/resolv.conf
echo nameserver 10.0.2.3 > /etc/resolv.conf # QEMU's
systemctl stop unattended-upgrades apt-daily.timer apt-daily-upgrade.timer || true
echo 'force-unsafe-io' > /etc/dpkg/dpkg.cfg.d/lab
apt-get -qq update
# shellcheck disable=SC2046 # a list
apt-get -qq install -y --no-install-recommends $(cat /lab/depends) network-manager wpasupplicant rfkill tcpdump iptables \
	ethtool curl openssl jq psmisc procps python3 socat bind9-dnsutils iputils-arping isc-dhcp-client avahi-daemon openssh-server
# For tests of neighbours: kept as packages, so that a test can install them without the internet.
apt-get -qq install -y --no-install-recommends --download-only ufw docker.io dnsmasq modemmanager

systemctl disable ssh.service ssh.socket || true # the lab's hosts don't need one; a test can start it
systemctl disable apt-daily.timer apt-daily-upgrade.timer man-db.timer fstrim.timer e2scrub_all.timer e2scrub_reap.service grub-common.service || true
systemctl disable systemd-networkd.service systemd-networkd.socket systemd-networkd-wait-online.service systemd-resolved.service || true
systemctl mask systemd-networkd.service systemd-networkd-wait-online.service
systemctl disable NetworkManager-wait-online.service || true
# hostapd's package starts its service by itself when it has settings; it has none. SegAP's own units use the program.
systemctl disable hostapd.service wpa_supplicant@.service || true
apt-get -qq purge -y cloud-init netplan.io unattended-upgrades systemd-resolved || true
rm -rf /etc/netplan /etc/cloud /var/lib/cloud /etc/resolv.conf
apt-get -qq install -y --no-install-recommends network-manager # in case the removal took it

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
echo 'kernel.panic=5' > /etc/sysctl.d/90-lab.conf
# The drivers of the disk and the console first: on a busy PC they took longer than the 30 seconds that Debian waits for a disk.
printf 'virtio_pci\nvirtio_console\nvirtio_blk\n' >> /etc/initramfs-tools/modules
update-initramfs -u
sed -i 's/^GRUB_TIMEOUT=.*/GRUB_TIMEOUT=0/; s/^GRUB_CMDLINE_LINUX=.*/GRUB_CMDLINE_LINUX="net.ifnames=0 console=hvc0 loglevel=4 mitigations=off apparmor=0"/' /etc/default/grub
rm -f /etc/default/grub.d/*cloud* 
echo 'GRUB_CMDLINE_LINUX_DEFAULT=""' >> /etc/default/grub
update-grub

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
ExecStartPre=/bin/sh -c 'mountpoint -q /lab || mount -t 9p -o trans=virtio,ro lab /lab'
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
systemctl mask serial-getty@hvc0.service # nobody logs in there
ls /lib/modules/*/kernel/drivers/net/wireless/virtual/mac80211_hwsim.ko*
rm -f /etc/dpkg/dpkg.cfg.d/lab /var/lib/systemd/random-seed
: > /etc/machine-id
journalctl --rotate --vacuum-size=1K || true
fstrim / || true
echo THE DISK IS READY
