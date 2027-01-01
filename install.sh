#!/usr/bin/env bash
#
# PzzaCode - device agent installer.
#
# Sets up the agent (the process that serves terminals, ports and saved state to
# the app) on this machine and, on Linux/macOS, registers it as a background
# service so it starts on boot. Safe to re-run: every step is idempotent.
#
# Usage:
#   sh install.sh                     # install as a "source" device (this is the box with tmux)
#   PZZA_SERVER_HOST=my-server sh install.sh   # install as a "client" (tunnels a server's ports over ssh)
#   PORT=5190 sh install.sh           # override the agent port (default 5190)
#
# Runs on Linux and macOS devices.

# --- bash --------------------------------------------------------------------
# The app starts this with `sh`, so it also runs where bash is missing (Alpine
# and other minimal systems). This part is plain POSIX sh: it installs bash
# when needed and runs the script again under bash. A shell reads one command
# at a time, so nothing below is parsed before the exec. Exit 10 is
# NEEDS_TERMINAL_EXIT below: sudo needs a password and nobody can type it.
# On macOS and Fedora /bin/sh is bash in POSIX mode, which runs again as plain
# bash too; PZZA_INSTALL_BASH stops a second round if that bash is still POSIX.
pzza_needs_bash=no
if [ -z "${BASH_VERSION:-}" ]; then
  pzza_needs_bash=yes
else
  case ":${SHELLOPTS:-}:" in *:posix:*) pzza_needs_bash=yes ;; esac
fi
if [ "$pzza_needs_bash" = yes ] && [ -z "${PZZA_INSTALL_BASH:-}" ]; then
  if ! command -v bash >/dev/null 2>&1; then
    if ! command -v apk >/dev/null 2>&1; then
      echo "  ✗ bash is required - install it with this system's package manager, then run this again." >&2
      exit 1
    fi
    if [ "$(id -u)" = 0 ]; then
      apk add --no-cache bash || exit 1
    elif command -v sudo >/dev/null 2>&1 && sudo -n true </dev/null >/dev/null 2>&1; then
      sudo -n apk add --no-cache bash || exit 1
    elif command -v sudo >/dev/null 2>&1 && [ -t 0 ]; then
      sudo apk add --no-cache bash || exit 1
    elif command -v sudo >/dev/null 2>&1; then
      echo "  ! root is needed to install: bash"
      echo "  ! sudo asks for a password here, so this continues in a terminal."
      exit 10
    else
      echo "  ✗ bash is required - install it as root (apk add bash), then run this again." >&2
      exit 1
    fi
  fi
  PZZA_INSTALL_BASH=1
  export PZZA_INSTALL_BASH
  exec bash "$0" "$@"
fi
unset pzza_needs_bash
# Running under bash now; nothing started from here may inherit the guard.
unset PZZA_INSTALL_BASH

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# A setting the installed agent already runs with, from its systemd unit or
# launchd plist (both written below), or nothing.
installed_setting() {
  local unit="$HOME/.config/systemd/user/pzzacode-agent.service"
  local plist="$HOME/Library/LaunchAgents/com.pzzacode.app.agent.plist"
  if [ -f "$unit" ]; then
    sed -n "s/^Environment=$1=//p" "$unit" | head -n 1
  elif [ -f "$plist" ]; then
    sed -n "s/.*<key>$1<\/key><string>\([^<]*\)<\/string>.*/\1/p" "$plist" | head -n 1
  fi
}
# An update (PZZA_UPDATE=1, the app's Update agent) keeps the port and role
# the agent runs with now, unless the caller names them.
if [ "${PZZA_UPDATE:-}" = 1 ]; then
  [ -n "${PORT+x}" ] || PORT="$(installed_setting PORT)"
  [ -n "${PZZA_SERVER_HOST+x}" ] || PZZA_SERVER_HOST="$(installed_setting PZZA_SERVER_HOST)"
fi
PORT="${PORT:-5190}"
SERVER_HOST="${PZZA_SERVER_HOST:-}"
if ! [[ "$PORT" =~ ^[0-9]{1,5}$ ]]; then echo "invalid PORT" >&2; exit 2; fi
VERSION="${PZZA_VERSION:-}"
if ! [[ "$VERSION" =~ ^([0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6})?$ ]]; then echo "invalid PZZA_VERSION" >&2; exit 2; fi
if ! [[ "$SERVER_HOST" =~ ^([A-Za-z0-9._][A-Za-z0-9._@-]{0,127})?$ ]]; then echo "invalid PZZA_SERVER_HOST" >&2; exit 2; fi
STATE_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/pzzacode"

if [ $# -gt 0 ]; then echo "unknown option: $1" >&2; exit 2; fi

# When the app runs this in a terminal (sudo needed a password), it waits for
# the outcome over ssh: PZZA_INSTALL_RESULT names this run, and its result is
# left in the state folder as "ok <id>" or "failed <id>" however it ends.
RESULT_ID="${PZZA_INSTALL_RESULT:-}"
if [ -n "$RESULT_ID" ]; then
  if ! [[ "$RESULT_ID" =~ ^[0-9a-f]{32}$ ]]; then echo "invalid PZZA_INSTALL_RESULT" >&2; exit 2; fi
  report_result() {
    local status="failed"
    if [ "$1" = 0 ]; then status="ok"; fi
    mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR" &&
      printf "%s %s\n" "$status" "$RESULT_ID" >"$STATE_DIR/install-result" || true
  }
  trap 'report_result $?' EXIT
fi

# --- pretty output -----------------------------------------------------------
if [ -t 1 ]; then
  B="\033[1m"; DIM="\033[2m"; G="\033[32m"; Y="\033[33m"; R="\033[31m"; C="\033[36m"; X="\033[0m"
else
  B=""; DIM=""; G=""; Y=""; R=""; C=""; X=""
fi
ok()   { printf "  ${G}✓${X} %s\n" "$1"; }
warn() { printf "  ${Y}!${X} %s\n" "$1"; }
err()  { printf "  ${R}✗${X} %s\n" "$1"; }
step() { printf "\n${B}%s${X}\n" "$1"; }

printf "${B}${C}PzzaCode${X}${B} - device agent installer${X}\n"
printf "${DIM}%s${X}\n" "$SCRIPT_DIR"

# --- prerequisites -----------------------------------------------------------
# Everything the agent relies on is installed here, so adding a device never
# stops at "install X first". Node.js comes from nodejs.org into this user's
# own data folder, which needs no root. Linux packages do, and so do the
# Command Line Tools and Homebrew on macOS: they install directly as root or
# through passwordless sudo. When sudo needs a password and nobody is at a
# terminal to type it (the Add a device dialog runs this over a
# non-interactive ssh), the installer stops with NEEDS_TERMINAL_EXIT and the
# app runs it again in a terminal, where sudo asks, and waits for its result.
step "Installing prerequisites"

NEEDS_TERMINAL_EXIT=10
NODE_MIN_MAJOR=18
NODE_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/pzzacode/node"
OS="$(uname -s)"

# Apple Silicon reports this flag even to a shell under Rosetta, where uname says x86_64.
if [ "$OS" = Darwin ] && [ "$(/usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null)" != 1 ]; then
  err "PzzaCode supports Macs with Apple Silicon only"
  exit 1
fi

# A Node.js this installer put in place earlier wins over an older system one,
# and Homebrew is not on a non-interactive ssh session's PATH on macOS.
if [ -x "$NODE_ROOT/current/bin/node" ]; then PATH="$NODE_ROOT/current/bin:$PATH"; fi
if [ "$OS" = Darwin ]; then PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; fi

node_ready() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 || return 1
  local major
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)" || return 1
  [ -n "$major" ] && [ "$major" -ge "$NODE_MIN_MAJOR" ]
}

# Official Node.js builds link against glibc; a musl system takes its own package.
# musl's `ldd --version` exits 1, so its output is matched without a pipeline
# (pipefail would turn the match into a failure).
is_musl() {
  [ -f /etc/alpine-release ] && return 0
  command -v ldd >/dev/null 2>&1 || return 1
  case "$(ldd --version 2>&1 || true)" in
    *[Mm][Uu][Ss][Ll]*) return 0 ;;
  esac
  return 1
}

detect_package_manager() {
  local pm
  if [ "$OS" = Darwin ]; then
    if command -v brew >/dev/null 2>&1; then echo brew; else echo none; fi
    return 0
  fi
  for pm in apt-get dnf zypper pacman apk; do
    if command -v "$pm" >/dev/null 2>&1; then echo "$pm"; return 0; fi
  done
  echo none
}
PM="$(detect_package_manager)"

# Commands the agent runs: tmux and python3 for sessions, ss and lsof for the
# port list and forwarding, ps for process details, git for Sync, curl for the
# health check and the Node.js download (tar and gzip unpack it). node-pty
# brings prebuilt binaries; on a Linux they do not run on (musl, an old glibc,
# another processor) it is compiled, with make, a C++ compiler and python3.
# macOS ships all of them except tmux.
required_commands() {
  if [ "$OS" = Darwin ]; then
    echo tmux
  else
    echo tmux python3 ss lsof ps git curl tar gzip make
  fi
}

# The package that provides a command under each package manager.
package_for() {
  case "$1:$2" in
    ss:dnf) echo iproute ;;
    ss:*) echo iproute2 ;;
    ps:apt-get | ps:zypper | ps:apk) echo procps ;;
    ps:*) echo procps-ng ;;
    python3:pacman) echo python ;;
    *) echo "$1" ;;
  esac
}

MISSING_PACKAGES=""
add_package() {
  case " $MISSING_PACKAGES " in
    *" $1 "*) ;;
    *) MISSING_PACKAGES="${MISSING_PACKAGES:+$MISSING_PACKAGES }$1" ;;
  esac
}
for command_name in $(required_commands); do
  command -v "$command_name" >/dev/null 2>&1 || add_package "$(package_for "$command_name" "$PM")"
done
if ! node_ready && [ "$OS" = Linux ] && is_musl; then
  add_package nodejs
  add_package npm
fi
# The C++ compiler node-pty's build uses (node-gyp runs `c++`, or `g++`).
if [ "$OS" = Linux ] && ! command -v c++ >/dev/null 2>&1 && ! command -v g++ >/dev/null 2>&1; then
  case "$PM" in
    dnf | zypper) add_package gcc-c++ ;;
    pacman) add_package gcc ;;
    apk) add_package g++; add_package linux-headers ;;
    *) add_package g++ ;;
  esac
fi

# The official Linux Node.js builds load libatomic.so.1, which minimal systems
# leave out; without it the downloaded node cannot even start.
has_libatomic() {
  local libs
  libs="$({ ldconfig -p || /sbin/ldconfig -p; } 2>/dev/null || true)"
  case "$libs" in
    *libatomic.so.1*) return 0 ;;
  esac
  return 1
}
if ! node_ready && [ "$OS" = Linux ] && ! is_musl && ! has_libatomic; then
  case "$PM" in
    apt-get | zypper) add_package libatomic1 ;;
    dnf) add_package libatomic ;;
    pacman) add_package gcc-libs ;;
  esac
fi
# curl needs the CA bundle for every https download, and systems that skip
# recommended packages install curl without it.
if [ "$OS" = Linux ] && [ ! -e /etc/ssl/certs/ca-certificates.crt ] &&
  [ ! -e /etc/pki/tls/certs/ca-bundle.crt ] && [ ! -e /etc/ssl/ca-bundle.pem ]; then
  add_package ca-certificates
fi

# On macOS, Python 3 and git come with the Command Line Tools (without them
# /usr/bin/python3 is only a stub that asks to install them), and tmux comes
# from Homebrew. Homebrew's installer brings the Command Line Tools as well.
DARWIN_TOOLS=""
if [ "$OS" = Darwin ]; then
  if ! command -v tmux >/dev/null 2>&1 && ! command -v brew >/dev/null 2>&1; then
    DARWIN_TOOLS="Homebrew"
  elif ! xcode-select -p >/dev/null 2>&1; then
    DARWIN_TOOLS="Command Line Tools"
  fi
fi

# How installs get root: direct (already root), passwordless sudo, or sudo
# asking on this terminal. Without a terminal the app continues in one.
ROOT_VIA="direct"
choose_root_access() {
  local what="$1"
  if [ "$(id -u)" = 0 ]; then
    ROOT_VIA="direct"
  elif command -v sudo >/dev/null 2>&1 && sudo -n true </dev/null >/dev/null 2>&1; then
    ROOT_VIA="sudo-nopass"
  elif command -v sudo >/dev/null 2>&1 && [ -t 0 ]; then
    # Someone is at a terminal (the app's install tile, or a manual run): sudo asks.
    ROOT_VIA="sudo"
  elif command -v sudo >/dev/null 2>&1; then
    warn "root is needed to install: $what"
    warn "sudo asks for a password here, so this continues in a terminal."
    exit "$NEEDS_TERMINAL_EXIT"
  else
    err "missing: $what - sudo is not available; install it as root, then run this again"
    exit 1
  fi
}
as_root() {
  case "$ROOT_VIA" in
    direct) "$@" ;;
    sudo-nopass) sudo -n "$@" ;;
    sudo) sudo "$@" ;;
  esac
}

# The same steps Homebrew's installer takes: flag an on-demand install, then
# install the newest Command Line Tools softwareupdate offers. The flag goes
# through root too, so one left by an interrupted root run never blocks this.
install_command_line_tools() {
  local flag=/tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress label
  as_root touch "$flag" || return 1
  label="$(softwareupdate -l 2>/dev/null | grep -B 1 -E 'Command Line Tools' |
    awk -F'*' '/^ *\*/ { print $2 }' | sed -e 's/^ *Label: //' -e 's/^ *//' | sort -V | tail -n 1 || true)"
  if [ -z "$label" ]; then
    as_root rm -f "$flag"
    err "softwareupdate offers no Command Line Tools - run xcode-select --install on the Mac, then run this again"
    return 1
  fi
  printf "  installing %s ...\n" "$label"
  as_root softwareupdate -i "$label" || { as_root rm -f "$flag"; return 1; }
  as_root rm -f "$flag"
  xcode-select -p >/dev/null 2>&1
}

# Homebrew's official installer. It calls sudo itself, so a password is asked
# here first and its non-interactive mode reuses that sudo session, kept alive
# in the background for as long as the install runs (it can outlast sudo's
# five-minute timeout).
install_homebrew() {
  local installer keepalive="" status=0
  if [ "$(id -u)" = 0 ]; then
    err "Homebrew does not install as root - add the device with its own user"
    return 1
  fi
  installer="$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" ||
    { err "could not download the Homebrew installer"; return 1; }
  if [ "$ROOT_VIA" = sudo ]; then
    sudo -v || return 1
    while sleep 60; do sudo -n -v 2>/dev/null || exit; done &
    keepalive=$!
  fi
  NONINTERACTIVE=1 /bin/bash -c "$installer" || status=$?
  if [ -n "$keepalive" ]; then kill "$keepalive" 2>/dev/null || true; fi
  [ "$status" = 0 ] && command -v brew >/dev/null 2>&1
}

if [ -n "$DARWIN_TOOLS" ]; then
  choose_root_access "$DARWIN_TOOLS"
  case "$DARWIN_TOOLS" in
    Homebrew) install_homebrew || { err "could not install Homebrew"; exit 1; } ;;
    *) install_command_line_tools || { err "could not install the Command Line Tools"; exit 1; } ;;
  esac
  PM="$(detect_package_manager)"
fi

install_packages() {
  case "$PM" in
    apt-get)
      as_root env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 update -q &&
        as_root env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y -q "$@" ;;
    dnf) as_root dnf install -y "$@" ;;
    zypper) as_root zypper --non-interactive install "$@" ;;
    # Arch supports no partial upgrades: syncing the package list means upgrading too.
    pacman) as_root pacman -Syu --needed --noconfirm "$@" ;;
    apk) as_root apk add --no-cache "$@" ;;
    brew) brew install "$@" ;;
    *) return 1 ;;
  esac
}

if [ -n "$MISSING_PACKAGES" ]; then
  if [ "$PM" = none ]; then
    if [ "$OS" = Darwin ]; then
      err "missing: $MISSING_PACKAGES - install Homebrew (https://brew.sh), then run this again"
    else
      err "missing: $MISSING_PACKAGES - no supported package manager found; install them, then run this again"
    fi
    exit 1
  fi
  # Homebrew installs as the user (it refuses root); everything else needs root.
  if [ "$PM" != brew ]; then choose_root_access "$MISSING_PACKAGES"; fi
  printf "  installing %s with %s ...\n" "$MISSING_PACKAGES" "$PM"
  read -r -a PACKAGES <<<"$MISSING_PACKAGES"
  if ! install_packages "${PACKAGES[@]}"; then
    err "could not install: $MISSING_PACKAGES"
    exit 1
  fi
fi
for command_name in $(required_commands); do
  if command -v "$command_name" >/dev/null 2>&1; then
    ok "$command_name"
  else
    err "$command_name is still missing after the install"
    exit 1
  fi
done
if [ "$OS" = Darwin ]; then
  if xcode-select -p >/dev/null 2>&1; then
    ok "Command Line Tools (python3, git)"
  else
    err "the Command Line Tools are still missing after the install"
    exit 1
  fi
fi

# A non-interactive ssh session on macOS skips ~/.zprofile, where Homebrew
# puts itself on the PATH, so tmux and other Homebrew tools the app runs over
# ssh would not be found. zsh reads ~/.zshenv and bash ~/.bashrc for those
# sessions; a marked block there adds Homebrew the way `brew shellenv` does.
SHELL_MARK="# >>> pzzacode >>>"
SHELL_END_MARK="# <<< pzzacode <<<"
configure_darwin_ssh_path() {
  local login_shell rc
  login_shell="$(dscl . -read "/Users/$(id -un)" UserShell 2>/dev/null | awk '{ print $2 }' || true)"
  case "${login_shell##*/}" in
    zsh) rc="$HOME/.zshenv" ;;
    bash) rc="$HOME/.bashrc" ;;
    *)
      warn "login shell ${login_shell:-unknown}: add /opt/homebrew/bin and /usr/local/bin to its PATH for ssh sessions"
      return 0 ;;
  esac
  if [ -f "$rc" ] && grep -qF "$SHELL_MARK" "$rc"; then
    ok "$rc already has the pzzacode block"
    return 0
  fi
  {
    printf "\n%s\n" "$SHELL_MARK"
    cat <<'PZZA_SSH_PATH'
# Homebrew for non-interactive ssh sessions, which skip ~/.zprofile.
for pzza_dir in /usr/local/bin /opt/homebrew/sbin /opt/homebrew/bin; do
  case ":$PATH:" in
    *":$pzza_dir:"*) ;;
    *) if [ -d "$pzza_dir" ]; then PATH="$pzza_dir:$PATH"; fi ;;
  esac
done
unset pzza_dir
export PATH
PZZA_SSH_PATH
    printf "%s\n" "$SHELL_END_MARK"
  } >>"$rc"
  ok "added Homebrew to the ssh PATH in $rc"
}
if [ "$OS" = Darwin ]; then configure_darwin_ssh_path; fi

# Installs the current Node.js LTS from nodejs.org into NODE_ROOT, checked
# against the release's published SHA-256 sums, and points NODE_ROOT/current
# at it. Runs in a subshell so its temporary folder always goes away. It is
# called inside an `if`, where bash suspends `set -e`, so every step checks
# its own result.
install_node() (
  local os arch version dist expected actual tmp
  case "$OS" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) err "no Node.js build for $OS"; return 1 ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    armv7l) arch=armv7l ;;
    ppc64le) arch=ppc64le ;;
    s390x) arch=s390x ;;
    *) err "no Node.js build for $(uname -m)"; return 1 ;;
  esac
  tmp="$(mktemp -d)" || return 1
  trap 'rm -rf "$tmp"' EXIT
  # index.json lists one release per line, newest first; LTS lines name their codename.
  curl -fsSL --retry 2 https://nodejs.org/dist/index.json -o "$tmp/index.json" ||
    { err "could not reach nodejs.org"; return 1; }
  version="$(grep -m1 '"lts":"' "$tmp/index.json" | sed -E 's/^.*"version":"(v[0-9]+\.[0-9]+\.[0-9]+)".*$/\1/')"
  if ! [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    err "could not read the current Node.js LTS version"
    return 1
  fi
  dist="node-$version-$os-$arch"
  printf "  downloading Node.js %s (%s-%s) ...\n" "$version" "$os" "$arch"
  curl -fsSL --retry 2 "https://nodejs.org/dist/$version/$dist.tar.gz" -o "$tmp/$dist.tar.gz" &&
    curl -fsSL --retry 2 "https://nodejs.org/dist/$version/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt" ||
    { err "could not download Node.js $version"; return 1; }
  expected="$(awk -v file="$dist.tar.gz" '$2 == file { print $1 }' "$tmp/SHASUMS256.txt")"
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$tmp/$dist.tar.gz" | awk '{ print $1 }')"
  else
    actual="$(shasum -a 256 "$tmp/$dist.tar.gz" | awk '{ print $1 }')"
  fi
  if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
    err "the Node.js download does not match its published checksum"
    return 1
  fi
  tar xzf "$tmp/$dist.tar.gz" -C "$tmp" &&
    mkdir -p "$NODE_ROOT" &&
    rm -rf "${NODE_ROOT:?}/$dist" &&
    mv "$tmp/$dist" "$NODE_ROOT/$dist" ||
    { err "could not unpack Node.js into $NODE_ROOT"; return 1; }
  # Only a build that starts becomes current, so a failed install never leaves
  # a broken node on the PATH and the next run tries again cleanly.
  if ! "$NODE_ROOT/$dist/bin/node" -v >/dev/null 2>&1; then
    err "Node.js $version does not start on this machine:"
    "$NODE_ROOT/$dist/bin/node" -v 2>&1 | sed 's/^/      /' || true
    rm -rf "${NODE_ROOT:?}/$dist"
    return 1
  fi
  ln -sfn "$dist" "$NODE_ROOT/current" || { err "could not activate Node.js $version"; return 1; }
)

# node, npm and npx in ~/.local/bin, so the user's own shells (and agent CLIs
# installed with npm) find them too. A file the user put there is never replaced.
link_node_tools() {
  local tool link
  mkdir -p "$HOME/.local/bin"
  for tool in node npm npx; do
    link="$HOME/.local/bin/$tool"
    if [ -L "$link" ]; then
      case "$(readlink "$link")" in
        "$NODE_ROOT"/*) ;;
        *) continue ;;
      esac
    elif [ -e "$link" ]; then
      continue
    fi
    ln -sfn "$NODE_ROOT/current/bin/$tool" "$link"
  done
}

if ! node_ready; then
  if [ "$OS" = Linux ] && is_musl; then
    err "Node.js v${NODE_MIN_MAJOR}+ with npm did not come from the package manager"
    exit 1
  fi
  if ! install_node; then exit 1; fi
  PATH="$NODE_ROOT/current/bin:$PATH"
  link_node_tools
  if ! node_ready; then
    err "Node.js v${NODE_MIN_MAJOR}+ with npm is not usable on this machine:"
    node -v 2>&1 | sed 's/^/      /' || true
    exit 1
  fi
fi
ok "node $(node -v)"

command -v ssh >/dev/null 2>&1 && ok "ssh present" || warn "ssh not found (only needed for client role)"

if [ -n "$SERVER_HOST" ]; then
  ok "role: client -> forwards to '${SERVER_HOST}'"
else
  ok "role: source (tmux/ports are local to this machine)"
fi

# --- dependencies ------------------------------------------------------------
step "Installing agent dependencies"
# npm ci installs the shipped lockfile's exact versions; npm install is the
# fallback when that lockfile is missing. npm's errors stay visible, since a
# failed native build (node-pty) is only explained there.
install_deps() {
  local dir="$1" label="$2"
  if [ -f "$dir/package.json" ]; then
    if ! ( cd "$dir" && export NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_PROGRESS=false &&
      if [ -f package-lock.json ]; then
        npm ci --no-audit --no-fund --loglevel=error
      else
        npm install --no-audit --no-fund --loglevel=error
      fi ); then
      err "could not install the $label dependencies - npm's error is above"
      exit 1
    fi
    ok "$label deps installed"
  fi
}
install_deps "$SCRIPT_DIR/server" "agent"
install_deps "$SCRIPT_DIR/mcp" "mcp"
# npm can succeed without building node-pty's native module (an npm that skips
# install scripts, a build that failed quietly); the agent cannot open a
# terminal without it, so load it before calling the install done.
pty_loads() { (cd "$SCRIPT_DIR/server" && node -e 'require("node-pty")' 2>&1); }
if [ "$OS" = Linux ] && ! pty_loads >/dev/null; then
  warn "node-pty has no ready build for this system, compiling it"
  (cd "$SCRIPT_DIR/server" && npm_config_build_from_source=true npm rebuild node-pty --loglevel=error) || true
fi
if ! pty_error="$(pty_loads)"; then
  err "node-pty does not load, so the agent cannot open terminals:"
  # The reason is Node's "Error: ..." line; the stack frames after it are noise.
  grep -m 1 -E 'Error' <<<"$pty_error" || head -n 5 <<<"$pty_error"
  exit 1
fi
ok "node-pty loads"

# --- state directory ---------------------------------------------------------
step "Preparing state directory"
node - "$STATE_DIR" <<'PZZA_PRIVATE_STATE'
const fs = require("node:fs");
const path = require("node:path");
function prepare(directory) {
  try { fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const before = fs.lstatSync(directory);
  if (!before.isDirectory() || before.isSymbolicLink() || (process.getuid && before.uid !== process.getuid())) throw new Error("App state must be a directory owned by this user, without symlinks");
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("App state directory changed during setup");
    fs.fchmodSync(fd, 0o700);
  } finally { fs.closeSync(fd); }
}
prepare(process.argv[2]);
prepare(path.join(process.argv[2], "backups"));
PZZA_PRIVATE_STATE
ok "$STATE_DIR"

# --- tmux config (idempotent) ------------------------------------------------
step "Configuring tmux"
TMUX_CONF="$HOME/.tmux.conf"
MARK="# >>> pzzacode >>>"
END_MARK="# <<< pzzacode <<<"
if [ -f "$TMUX_CONF" ] && grep -qF "$MARK" "$TMUX_CONF"; then
  ok "tmux.conf already has the pzzacode block"
else
  {
    printf "\n%s\n" "$MARK"
    echo "set -g mouse on"
    echo "set -g set-clipboard off"
    echo 'set -as terminal-features ",xterm-256color:RGB"'
    echo "set-environment -g COLORTERM truecolor"
    printf "%s\n" "$END_MARK"
  } >> "$TMUX_CONF"
  ok "appended truecolor + mouse + no-copy-on-select to $TMUX_CONF"
  command -v tmux >/dev/null 2>&1 && tmux source-file "$TMUX_CONF" 2>/dev/null || true
fi

# --- service registration ----------------------------------------------------
step "Registering background service"
NODE_BIN="$(command -v node)"
ENTRY="$SCRIPT_DIR/server/index.js"

register_systemd() {
  local unit_dir="$HOME/.config/systemd/user"
  mkdir -p "$unit_dir"
  # KillMode=process: a tmux server the agent starts lives in this unit's
  # cgroup, and the default (control-group) would kill it, and every session
  # on the device, whenever the agent stops, restarts or crashes. Only the
  # agent process itself is stopped. Re-running this installer rewrites the
  # unit and daemon-reload applies it to an already running agent.
  cat > "$unit_dir/pzzacode-agent.service" <<UNIT
[Unit]
Description=PzzaCode device agent
After=network.target

[Service]
Type=simple
Environment=PORT=${PORT}
Environment=PZZA_SERVER_HOST=${SERVER_HOST}
WorkingDirectory=${SCRIPT_DIR}
ExecStart=${NODE_BIN} ${ENTRY}
KillMode=process
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
UNIT
  systemctl --user daemon-reload
  # restart, not enable --now: an agent that already runs (an update) must
  # load the files just installed. KillMode=process keeps its tmux sessions.
  systemctl --user enable pzzacode-agent.service
  systemctl --user restart pzzacode-agent.service
  loginctl enable-linger "$USER" >/dev/null 2>&1 || warn "could not enable linger (agent won't start until you log in)"
  ok "systemd user service 'pzzacode-agent' enabled and started"
}

# sed rather than ${var//&/...}: bash 5.2 treats & in that replacement as the match.
xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'
}

register_launchd() {
  local plist="$HOME/Library/LaunchAgents/com.pzzacode.app.agent.plist"
  # launchd starts the agent with only /usr/bin:/bin:/usr/sbin:/sbin, where
  # Homebrew's tmux and this installer's Node.js are not.
  local agent_path
  agent_path="$(dirname "$NODE_BIN"):$HOME/.local/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  # Every value goes into XML: a path or host with & or < would break the plist.
  local x_node x_entry x_dir x_port x_server x_path
  x_node="$(xml_escape "$NODE_BIN")"; x_entry="$(xml_escape "$ENTRY")"; x_dir="$(xml_escape "$SCRIPT_DIR")"
  x_port="$(xml_escape "$PORT")"; x_server="$(xml_escape "$SERVER_HOST")"; x_path="$(xml_escape "$agent_path")"
  mkdir -p "$HOME/Library/LaunchAgents"
  # AbandonProcessGroup: launchd must not take a tmux server the agent started
  # down with the agent when it exits or restarts.
  cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.pzzacode.app.agent</string>
  <key>ProgramArguments</key><array><string>${x_node}</string><string>${x_entry}</string></array>
  <key>WorkingDirectory</key><string>${x_dir}</string>
  <key>EnvironmentVariables</key><dict>
    <key>PORT</key><string>${x_port}</string>
    <key>PZZA_SERVER_HOST</key><string>${x_server}</string>
    <key>PATH</key><string>${x_path}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
</dict></plist>
PLIST
  launchctl unload "$plist" >/dev/null 2>&1 || true
  launchctl load "$plist"
  ok "launchd agent 'com.pzzacode.app.agent' loaded"
}

if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  register_systemd
elif [ "$(uname)" = "Darwin" ] && command -v launchctl >/dev/null 2>&1; then
  register_launchd
else
  warn "no systemd/launchd - start the agent manually:"
  warn "  PORT=${PORT} PZZA_SERVER_HOST='${SERVER_HOST}' ${NODE_BIN} ${ENTRY}"
fi

# --- verify ------------------------------------------------------------------
step "Verifying"
sleep 1
AGENT_UP=0
for i in 1 2 3 4 5; do
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    ok "agent responding on http://127.0.0.1:${PORT}"
    AGENT_UP=1
    break
  fi
  [ "$i" = 5 ] || sleep 1
done

if [ "$AGENT_UP" = 1 ]; then
  # The app reads this to tell when this device is behind it. An install that
  # names no version leaves none, which counts as behind.
  if [ -n "$VERSION" ]; then printf "%s\n" "$VERSION" >"$SCRIPT_DIR/version"; else rm -f "$SCRIPT_DIR/version"; fi
  printf "\n${B}${G}Done.${X} Open the app and it will connect to this agent on port ${B}${PORT}${X}.\n"
else
  if [ "$OS" = Darwin ]; then
    warn "agent not responding yet - check: launchctl list com.pzzacode.app.agent"
  else
    warn "agent not responding yet - check: systemctl --user status pzzacode-agent"
  fi
  printf "\n${B}${Y}Installed.${X} The agent is not running yet; once it is, the app connects to it on port ${B}${PORT}${X}.\n"
fi
