// Which PzzaCode session a local process runs in: the tmux pane whose shell is
// among its ancestors. An agent asks through its MCP server, which it started,
// so no environment variable has to survive the way there.
import { execFile } from "node:child_process";
import { tmuxArgs } from "./tmux-client.js";

const read = (command, args) => new Promise((resolve) => {
  execFile(command, args, { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => resolve(error ? "" : String(stdout)));
});

export async function currentSession(pid, { run = read, tmux = tmuxArgs([]) } = {}) {
  if (!Number.isInteger(pid) || pid < 2) throw new Error("Invalid process ID");
  const [processes, listed] = await Promise.all([
    run("ps", ["-axo", "pid=,ppid="]),
    run("tmux", ["-u", ...tmux, "list-panes", "-a", "-F", "#{pane_pid}\t#{window_index}\t#{session_name}\t#{pane_current_path}"]),
  ]);
  const parents = new Map(processes.split("\n").map((line) => line.trim().split(/\s+/).map(Number)));
  const panes = new Map();
  for (const line of listed.split("\n")) {
    const [pane, window, session, ...cwd] = line.split("\t");
    // The app's own views list the panes of the session they show; that session is the answer.
    if (!session || session.startsWith("pzza-v-")) continue;
    panes.set(Number(pane), { session, window: Number(window), cwd: cwd.join("\t") });
  }
  const seen = new Set();
  for (let current = pid; current > 1 && !seen.has(current); current = parents.get(current)) {
    if (panes.has(current)) return { inPzzaCode: true, ...panes.get(current) };
    seen.add(current);
  }
  return { inPzzaCode: false };
}
