// Fixed setup commands a new terminal tile can run on a device so Sync can
// reach private repositories there: install git, or install the GitHub CLI
// and sign it in for git. A request only names one of these ids; no client
// text ever reaches the command line.
//
// Each script is POSIX sh typed into the user's login shell as
// `sh -c '<script>'`, so it runs the same under bash, zsh, fish and csh. That
// is why the scripts hold no single quote, no "!" (csh history), no backslash
// pair (fish) and no newline. Package installs use sudo and ask for the
// password in the tile; GitHub sign-in uses gh's browser flow.
import { APP_VERSION } from "./config.js";
import { SSH_TOKEN } from "./shell.js";

const BREW_PATH = `PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"`;
const FAIL = `pz_fail() { echo "$1"; exit 1; }`;

// GitHub's published install steps (cli.github.com packages), keeping the
// downloaded keyring in a temporary file so a failed download never replaces it.
const APT_GH = `pz_apt_gh() { { command -v wget >/dev/null 2>&1 || { sudo apt-get update && sudo apt-get install -y wget; }; } && ` +
  `sudo mkdir -p -m 755 /etc/apt/keyrings && pz_key=$(mktemp) && trap "rm -f $pz_key" EXIT && ` +
  `wget -nv -O "$pz_key" https://cli.github.com/packages/githubcli-archive-keyring.gpg && ` +
  `sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg <"$pz_key" >/dev/null && ` +
  `sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg && sudo mkdir -p -m 755 /etc/apt/sources.list.d && ` +
  `echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null && ` +
  `sudo apt-get update && sudo apt-get install -y gh; }`;
// Fedora ships gh; elsewhere the GitHub repository is added (dnf5, then dnf4 syntax).
const DNF_GH = `pz_dnf_gh() { sudo dnf install -y gh && return 0; ` +
  `{ { sudo dnf install -y dnf5-plugins && sudo dnf config-manager addrepo --from-repofile=https://cli.github.com/packages/rpm/gh-cli.repo; } || ` +
  `{ sudo dnf install -y "dnf-command(config-manager)" && sudo dnf config-manager --add-repo https://cli.github.com/packages/rpm/gh-cli.repo; }; } && ` +
  `sudo dnf install -y gh; }`;
const INSTALL_GH = `command -v gh >/dev/null 2>&1 || { echo "Installing the GitHub CLI (gh)..."; ` +
  `if command -v brew >/dev/null 2>&1; then brew install gh; ` +
  `elif command -v apt-get >/dev/null 2>&1; then pz_apt_gh; ` +
  `elif command -v dnf >/dev/null 2>&1; then pz_dnf_gh; ` +
  `else pz_fail "Install the GitHub CLI from https://cli.github.com, then run this again."; fi || pz_fail "Could not install the GitHub CLI."; }`;
const SETUP_GIT = `gh auth setup-git --hostname github.com || pz_fail "Could not connect git to the GitHub CLI."`;
const READY = `echo "GitHub is ready on this device. Rescan in Sync."`;

const script = (...steps) => steps.join("; ");

const DEVICE_SETUPS = {
  git: script(
    BREW_PATH, FAIL,
    `command -v git >/dev/null 2>&1 && git --version >/dev/null 2>&1 && { echo "git is already installed. Rescan in Sync."; exit 0; }`,
    `if [ "$(uname -s)" = Darwin ]; then xcode-select --install; echo "Finish the installer window, then rescan in Sync."; exit 0; ` +
    `elif command -v apt-get >/dev/null 2>&1; then sudo apt-get update && sudo apt-get install -y git; ` +
    `elif command -v dnf >/dev/null 2>&1; then sudo dnf install -y git; ` +
    `elif command -v brew >/dev/null 2>&1; then brew install git; ` +
    `else pz_fail "Install git with this device package manager, then rescan in Sync."; fi || pz_fail "Could not install git."`,
    `echo "git is installed. Rescan in Sync."`,
  ),
  // https origins: a gh sign-in, then gh as git's credential helper.
  github: script(
    BREW_PATH, FAIL, APT_GH, DNF_GH, INSTALL_GH,
    `gh auth status --hostname github.com >/dev/null 2>&1 || gh auth login --hostname github.com --git-protocol https --web || pz_fail "GitHub sign-in did not finish."`,
    SETUP_GIT, READY,
  ),
  // ssh origins: gh's ssh sign-in offers to upload or create a key, and
  // github.com's host keys come from GitHub's API over the signed-in https
  // connection, so git over ssh never meets an unknown host key in Sync.
  "github-ssh": script(
    BREW_PATH, FAIL, APT_GH, DNF_GH, INSTALL_GH,
    `gh auth login --hostname github.com --git-protocol ssh --web || pz_fail "GitHub sign-in did not finish."`,
    `ssh-keygen -F github.com >/dev/null 2>&1 || { mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && gh api meta --jq ".ssh_keys[] | \\"github.com \\" + ." >>"$HOME/.ssh/known_hosts"; } || pz_fail "Could not add the github.com host keys."`,
    SETUP_GIT, READY,
  ),
};

const typedSafely = text => !/['!\n]|\\\\/.test(text);
for (const [id, text] of Object.entries(DEVICE_SETUPS)) {
  if (!typedSafely(text)) throw new Error(`Device setup ${id} cannot be typed safely into every shell.`);
}

export const DEVICE_SETUP_IDS = Object.freeze(Object.keys(DEVICE_SETUPS));

// The agent install on a device being added, when sudo there needs a password.
// Unlike the setups above it runs on this machine, not on the device: the Add
// a device dialog has already copied the installer there, but the device may
// lack tmux and Python, so no tile can open on it yet. An interactive ssh
// session runs the whole install, so sudo asks for the device password in the
// tile and the app never sees it; `result` names the run, and the dialog's
// install stream waits for its outcome (server/lib/install.js). The details
// come from the dialog, so each is held to a strict shape before it reaches
// the command line.
export const AGENT_INSTALL_SETUP = "agent-install";
const IDENTITY_PATH = /^~?\/[A-Za-z0-9._/+-]{1,1024}$/;
const RESULT_ID = /^[0-9a-f]{32}$/;
const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;

function agentInstallScript(connection) {
  const invalid = () => { throw new Error("Invalid device connection for the agent install."); };
  if (!connection || typeof connection !== "object" || Array.isArray(connection)) invalid();
  if (Object.keys(connection).some(key => !["target", "port", "identity", "agentPort", "serverHost", "result", "update"].includes(key))) invalid();
  const { target, port, identity, agentPort = 5190, serverHost, result, update } = connection;
  if (typeof target !== "string" || !SSH_TOKEN.test(target)) invalid();
  if (port !== undefined && !validPort(port)) invalid();
  if (identity !== undefined && (typeof identity !== "string" || !IDENTITY_PATH.test(identity))) invalid();
  if (!validPort(agentPort)) invalid();
  if (serverHost !== undefined && (typeof serverHost !== "string" || !SSH_TOKEN.test(serverHost))) invalid();
  if (typeof result !== "string" || !RESULT_ID.test(result)) invalid();
  // An update keeps the device's own port and role (install.sh PZZA_UPDATE).
  if (update !== undefined && (typeof update !== "boolean" || (update && (serverHost !== undefined || connection.agentPort !== undefined)))) invalid();
  // `env` sets the variables in any login shell on the device (csh has no VAR=value prefix).
  const version = APP_VERSION ? `PZZA_VERSION=${APP_VERSION} ` : "";
  const install = update
    ? `env ${version}PZZA_UPDATE=1 PZZA_INSTALL_RESULT=${result} sh ~/pzzacode-agent/install.sh`
    : `env ${version}PORT=${agentPort} PZZA_SERVER_HOST=${serverHost ?? ""} PZZA_INSTALL_RESULT=${result} sh ~/pzzacode-agent/install.sh`;
  // -t gives sudo a terminal to ask on; strict host keys as in every other ssh call.
  const ssh = ["ssh", "-t", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=8",
    ...(port ? ["-p", String(port)] : []), ...(identity ? ["-i", identity] : []),
    "--", target, `"${install}"`].join(" ");
  return script(
    FAIL,
    `echo "Installing the PzzaCode agent on ${target}. Type the device password when sudo asks."`,
    `${ssh} || pz_fail "The install did not finish. Read the output above; the app shows it failed."`,
    `echo "The install finished. The app adds ${target} on its own; this terminal can be closed."`,
  );
}

/**
 * The line typed into a new tile for one setup id; throws for anything else.
 * `connection` ({ target, port?, identity?, agentPort?, serverHost?, result })
 * belongs to the agent install setup only.
 */
export function deviceSetupCommand(id, connection) {
  if (id === AGENT_INSTALL_SETUP) {
    const text = agentInstallScript(connection);
    if (!typedSafely(text)) throw new Error("Invalid device connection for the agent install.");
    return `sh -c '${text}'`;
  }
  if (typeof id !== "string" || !Object.hasOwn(DEVICE_SETUPS, id)) throw new Error("Choose a supported device setup.");
  if (connection !== undefined) throw new Error("This device setup takes no connection.");
  return `sh -c '${DEVICE_SETUPS[id]}'`;
}
