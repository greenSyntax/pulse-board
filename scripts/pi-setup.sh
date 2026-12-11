#!/usr/bin/env bash
# One-time host setup on the Raspberry Pi. Run with: sudo scripts/pi-setup.sh
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "Run with sudo" >&2; exit 1; }
[ "$(uname -m)" = aarch64 ] || { echo "Needs the 64-bit OS (uname -m is $(uname -m))" >&2; exit 1; }
. /etc/os-release
[ "${VERSION_CODENAME:-}" = trixie ] || { echo "Expected Raspberry Pi OS Lite 64-bit (trixie), found ${VERSION_CODENAME:-unknown}" >&2; exit 1; }

echo "Model: $(tr -d '\0' < /proc/device-tree/model 2>/dev/null || echo unknown)"
case "$(findmnt -no SOURCE /)" in
  /dev/mmcblk*) echo "WARNING: the system is on the SD card. Database writes will wear it out; boot from a USB SSD." ;;
esac

apt-get update
apt-get install -y docker.io docker-compose rclone zram-tools
printf 'ALGO=zstd\nSIZE=2048\n' > /etc/default/zramswap
systemctl enable --now zramswap docker
systemctl restart zramswap

# Docker memory limits need the memory cgroup, which Raspberry Pi kernels may leave off.
cmdline=/boot/firmware/cmdline.txt
if ! grep -qw memory /sys/fs/cgroup/cgroup.controllers 2>/dev/null; then
  cp "$cmdline" "$cmdline.bak"
  sed -i '1 s/$/ cgroup_enable=memory/' "$cmdline"
  echo "Enabled the memory cgroup. Reboot before starting Pulse."
fi

user="${SUDO_USER:-}"
if [ -n "$user" ]; then
  usermod -aG docker "$user"
  echo "Added $user to the docker group (log out and back in)."
fi
echo "Done."
