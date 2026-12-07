# Turns on GNOME Remote Login (the system RDP service behind GDM) so PzzaCode
# can open this device's desktop through an SSH tunnel. Runs as root through
# sudo; $1 is the Remote Login account name for a new setup. Safe to run again:
# an existing account and certificate are kept. The RDP port is never opened
# in the firewall; PzzaCode reaches it on 127.0.0.1 over SSH.
#
# Everything runs inside main with stdin closed: this script itself arrives on
# stdin, and a package manager reading stdin would swallow the rest of it.
main() {
  set -eu
  export LC_ALL=C
  rdp_user=$1
  fail() { printf 'ERROR: %s\n' "$1"; exit "${2:-1}"; }
  step() { printf '\n==> %s\n' "$1"; }

  [ "$(id -u)" = 0 ] || fail "Remote Login setup must run through sudo."
  ssh_user=${SUDO_USER:-root}
  case "$ssh_user" in
    *[!A-Za-z0-9._-]* | -*) fail "Unexpected user name: $ssh_user" ;;
  esac
  case "$rdp_user" in
    "" | *[!A-Za-z0-9_-]* | [0-9-]*) fail "Unexpected Remote Login account name." ;;
  esac

  step "Installing GNOME Remote Desktop"
  # The missing packages become the positional parameters ($1 was saved above).
  # Package output goes to stderr: it shows in Terminal, and over SSH it can
  # never fill the stdout the app reads.
  set --
  command -v grdctl >/dev/null 2>&1 || set -- "$@" gnome-remote-desktop
  command -v openssl >/dev/null 2>&1 || set -- "$@" openssl
  command -v runuser >/dev/null 2>&1 || set -- "$@" util-linux
  if [ "$#" -eq 0 ]; then
    echo "Already installed."
  elif command -v apt-get >/dev/null 2>&1; then
    # A freshly booted device can be running its automatic updates; wait for them.
    DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 update -q >&2 ||
      fail "apt could not refresh its package lists."
    DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -q "$@" >&2 ||
      fail "apt could not install $*."
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q "$@" >&2 || fail "dnf could not install $*."
  else
    fail "Install gnome-remote-desktop with this device's package manager, then try again." 3
  fi
  grd=$(command -v grdctl) || fail "grdctl is still missing after the install." 3
  getent passwd gnome-remote-desktop >/dev/null 2>&1 ||
    fail "This GNOME Remote Desktop has no Remote Login service (GNOME 46 or newer is needed)." 3
  systemctl cat gnome-remote-desktop.service >/dev/null 2>&1 ||
    fail "This GNOME Remote Desktop has no system service for Remote Login." 3

  step "Preparing the TLS certificate"
  # The certificate folder belongs to the account the network-facing daemon
  # runs as, so it is only ever touched as that account, never as root.
  grd_home=$(getent passwd gnome-remote-desktop | cut -d: -f6)
  [ ! -L "$grd_home" ] || fail "Refusing to use $grd_home: it is a symbolic link."
  [ -d "$grd_home" ] || install -d -o gnome-remote-desktop -g "$(id -gn gnome-remote-desktop)" -m 700 "$grd_home"
  as_grd() { runuser -u gnome-remote-desktop -- "$@"; }
  cert_dir="$grd_home/.local/share/gnome-remote-desktop"
  as_grd mkdir -p -m 700 "$cert_dir" || fail "Could not create $cert_dir."
  if as_grd test -s "$cert_dir/rdp-tls.crt" && as_grd test -s "$cert_dir/rdp-tls.key"; then
    echo "Keeping the existing certificate."
  else
    as_grd sh -c 'umask 077 && exec openssl req -new -newkey rsa:2048 -days 3650 -nodes -x509 -subj "/CN=$1-remote-login" -out "$2" -keyout "$3"' \
      sh "$(hostname)" "$cert_dir/rdp-tls.crt" "$cert_dir/rdp-tls.key" >/dev/null 2>&1 ||
      fail "Could not create the TLS certificate."
    echo "Created a new certificate."
  fi
  "$grd" --system rdp set-tls-cert "$cert_dir/rdp-tls.crt" 2>/dev/null || fail "grdctl could not set the TLS certificate."
  "$grd" --system rdp set-tls-key "$cert_dir/rdp-tls.key" 2>/dev/null || fail "grdctl could not set the TLS key."

  step "Setting the Remote Login account"
  field() {
    "$grd" --system status --show-credentials 2>/dev/null | sed -n "s/^[[:space:]]*$1: //p" | head -n 1
  }
  is_set() { case "$1" in "" | "(null)" | "(empty)") return 1 ;; esac; }
  restart=0
  if is_set "$(field Username)" && is_set "$(field Password)"; then
    echo "Keeping the existing account $(field Username)."
  else
    # A random password, typed into grdctl's prompt so it never shows in the process list.
    od -An -N16 -tx1 /dev/urandom | tr -d ' \n' | "$grd" --system rdp set-credentials "$rdp_user" >/dev/null 2>&1 ||
      fail "grdctl could not save the Remote Login account."
    is_set "$(field Password)" || fail "The Remote Login account could not be saved."
    echo "Created the account $rdp_user with a random password."
    restart=1
  fi

  step "Starting Remote Login"
  "$grd" --system rdp enable 2>/dev/null || fail "grdctl could not enable Remote Login."
  systemctl enable gnome-remote-desktop.service >/dev/null 2>&1 || true
  if [ "$restart" = 1 ] || ! systemctl is-active --quiet gnome-remote-desktop.service; then
    systemctl restart gnome-remote-desktop.service || fail "The gnome-remote-desktop service did not start."
  fi
  port=$(field Port)
  case "$port" in "" | *[!0-9]*) port=3389 ;; esac
  # The listener must be the Remote Login daemon itself: another RDP server
  # (xrdp, or desktop sharing in a user session) on the port would answer instead.
  listener() { ss -tlnpH 2>/dev/null | grep ":$port " || true; }
  tries=0
  until listener | grep -q 'gnome-remote-de'; do
    tries=$((tries + 1))
    if [ "$tries" -gt 20 ]; then
      [ -z "$(listener)" ] || fail "Another program is listening on port $port. Stop it, then try again."
      fail "Remote Login is not listening on port $port."
    fi
    sleep 0.5
  done
  echo "Listening on port $port (reached only through SSH)."

  if [ "$ssh_user" != root ]; then
    step "Letting $ssh_user read the Remote Login account"
    rule="$ssh_user ALL=(root) NOPASSWD: $grd --system status --show-credentials"
    tmp=$(mktemp)
    printf '%s\n%s\n' "# PzzaCode reads the Remote Login account over SSH with this one command. Delete this file to revoke it." "$rule" >"$tmp"
    if ! visudo -cf "$tmp" >/dev/null; then
      rm -f "$tmp"
      fail "The sudo rule did not validate."
    fi
    install -o root -g root -m 440 "$tmp" /etc/sudoers.d/pzzacode-remote-login
    rm -f "$tmp"
    echo "Only this exact command runs without a password; sudo is unchanged otherwise."
  fi

  printf '\nPZZA_REMOTE_LOGIN_READY\n'
}
main "$@" </dev/null
