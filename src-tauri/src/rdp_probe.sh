# Reports what a device offers for remote desktop, one "PZZA_<KEY> value" line
# per fact. Runs as the SSH user and never asks for a password. The caller sets
# mode=login to receive the Remote Login password; any other mode prints only
# whether one is set. The output is parsed by rdp_setup.rs.
export LC_ALL=C
uid=$(id -u)
export XDG_RUNTIME_DIR="/run/user/$uid"
export DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus"

echo "PZZA_OS $(uname -s)"
if sudo -n true >/dev/null 2>&1; then echo "PZZA_SUDO yes"; else echo "PZZA_SUDO no"; fi
# Remote Login hands each connection to GDM's remote display support.
if systemctl cat gdm.service >/dev/null 2>&1 || systemctl cat gdm3.service >/dev/null 2>&1; then
  echo "PZZA_GDM yes"
else
  echo "PZZA_GDM no"
fi
if command -v grdctl >/dev/null 2>&1; then echo "PZZA_GRDCTL yes"; else echo "PZZA_GRDCTL no"; fi
if command -v apt-get >/dev/null 2>&1; then echo "PZZA_PM apt"
elif command -v dnf >/dev/null 2>&1; then echo "PZZA_PM dnf"
else echo "PZZA_PM none"; fi

# Readable only through the sudo rule the setup installs (or passwordless sudo).
if status=$(timeout 6 sudo -n grdctl --system status --show-credentials 2>/dev/null); then
  echo "PZZA_GRD_BEGIN"
  if [ "${mode:-}" = login ]; then
    printf '%s\n' "$status"
  else
    printf '%s\n' "$status" | sed -E '/^[[:space:]]*Password: (\((null|empty)\))?$/!s/^([[:space:]]*Password: ).*/\1set/'
  fi
  echo "PZZA_GRD_END"
fi
echo "PZZA_ACTIVE $(timeout 6 systemctl is-active gnome-remote-desktop.service 2>/dev/null)"
echo "PZZA_LOCKED $(timeout 6 gdbus call --session --dest org.gnome.ScreenSaver --object-path /org/gnome/ScreenSaver --method org.gnome.ScreenSaver.GetActive 2>/dev/null)"
