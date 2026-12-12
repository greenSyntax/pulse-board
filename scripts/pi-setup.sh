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
systemctl enable --now docker

# Do the steps that must not be skipped first, so a later failure cannot leave them undone.
user="${SUDO_USER:-}"
if [ -n "$user" ]; then
  usermod -aG docker "$user"
  echo "Added $user to the docker group (log out and back in, or reboot)."
fi

# Docker memory limits need the memory cgroup, which Raspberry Pi kernels leave off.
cmdline=/boot/firmware/cmdline.txt
reboot_needed=0
if ! grep -qw memory /sys/fs/cgroup/cgroup.controllers 2>/dev/null; then
  if ! grep -qw cgroup_enable=memory "$cmdline"; then
    cp "$cmdline" "$cmdline.bak"
    sed -i '1 s/[[:space:]]*$/ cgroup_enable=memory/' "$cmdline"
    echo "Enabled the memory cgroup."
  fi
  reboot_needed=1
fi

# Compressed swap is a nice-to-have. A failure here is reported but does not stop the setup.
printf 'ALGO=zstd\nSIZE=2048\n' > /etc/default/zramswap
if ! systemctl enable --now zramswap 2>/dev/null || ! systemctl restart zramswap 2>/dev/null; then
  echo "WARNING: zramswap did not start (Pulse still works). Details: journalctl -u zramswap -n 20 --no-pager" >&2
fi

if [ "$reboot_needed" = 1 ]; then
  echo "Done. Reboot now (sudo reboot) before starting Pulse."
else
  echo "Done. Log out and back in so the docker group applies, then continue with the README."
fi
