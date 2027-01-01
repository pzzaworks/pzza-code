import test from "node:test";
import assert from "node:assert/strict";
import { readFolderTrust } from "../lib/agent-questions.js";
import { createBots } from "../lib/bots.js";

const FOLDER = "/Users/dev/projects/example-org/project";
const CLAUDE = [
  "─".repeat(100), " Trust this folder?", "", ` ${FOLDER}`, "", " Files here can run code without asking. Learn more", "",
  " ❯ No, exit", "   Yes, I trust this folder", "", " enter to confirm · esc to cancel", "", "",
];
const CLAUDE_WRAPPED = [
  "─".repeat(50), " Trust this folder?", "", " │ /Users/dev/projects/example-org/a-rather-long-r", " │ epository-name", "",
  " Files here can run code without asking.", " Learn more", "", " ❯ No, exit", "   Yes, I trust this folder", "", " enter to confirm · esc to cancel",
];
// Codex 0.180.0 as tmux drew it in a 100-column pane, with a neutral path.
const CODEX = [
  "  Folder access", "", `  ${FOLDER}`, "",
  "  Trust this folder? Codex can read, edit, and run files here, subject to your permission",
  "  settings. Folder settings can run code automatically, even without a model request. Continue",
  "  only if you trust these files. Your trust decision will be saved.", "",
  "› 1. Trust and continue", "  2. Back to Agent Command Center", "", "  enter continue · esc back · ⌃c quit",
];
// Laid out after the dialogs in the agents' own sources and guides.
const CLINE = [
  `┌  ${FOLDER}`, "│", "│  Cline automatically loads rules, skills, hooks, and plugins from this", "│  folder, and can read, edit, and run its files. Only continue if you", "│  trust where it came from.", "│",
  "◆  Do you trust the files in this folder?", "│  ● Yes, I trust this folder", "│  ○ No, exit", "└",
];
const GEMINI = [
  "╭" + "─".repeat(80) + "╮", "│ Do you trust the files in this folder?" + " ".repeat(41) + "│", "│" + " ".repeat(80) + "│",
  "│ Trusting a folder allows Gemini CLI to load its local configurations." + " ".repeat(10) + "│", "│" + " ".repeat(80) + "│",
  "│ ● 1. Trust folder (project)" + " ".repeat(52) + "│", "│   2. Trust parent folder (example-org)" + " ".repeat(41) + "│", "│   3. Don't trust" + " ".repeat(63) + "│",
  "╰" + "─".repeat(80) + "╯",
];
const COPILOT = [
  "╭" + "─".repeat(80) + "╮", "│ Confirm folder trust" + " ".repeat(59) + "│", "│ " + FOLDER.padEnd(79) + "│",
  "│ Do you trust the files in this folder?" + " ".repeat(41) + "│", "│ ❯ 1. Yes" + " ".repeat(71) + "│",
  "│   2. Yes, and remember this folder for future sessions" + " ".repeat(25) + "│", "│   3. No, exit (Esc)" + " ".repeat(60) + "│", "╰" + "─".repeat(80) + "╯",
];

test("the folder trust question is read for the bot's own folder", () => {
  const claude = readFolderTrust(CLAUDE, FOLDER);
  assert.deepEqual([claude?.selected, claude?.trust], [0, 1]);
  assert.equal(readFolderTrust(CLAUDE, `${FOLDER}/`)?.trust, 1);
  assert.equal(readFolderTrust(CLAUDE, "~/projects/example-org/project")?.trust, 1);
  assert.equal(readFolderTrust(CLAUDE_WRAPPED, "/Users/dev/projects/example-org/a-rather-long-repository-name")?.trust, 1);
  assert.equal(readFolderTrust(CLAUDE.map(line => line.replace(FOLDER, "/home/dev")), "~")?.trust, 1);
  // Only this folder, never its parent and never for good.
  assert.equal(readFolderTrust(GEMINI, FOLDER)?.trust, 0);
  assert.equal(readFolderTrust(COPILOT, FOLDER)?.trust, 0);
  assert.equal(readFolderTrust(CODEX, FOLDER)?.trust, 0);
  assert.equal(readFolderTrust(CLINE, FOLDER)?.trust, 0);
});

test("everything else is left to the user", () => {
  const not = (lines, why, cwd = FOLDER) => assert.equal(readFolderTrust(lines, cwd), null, why);
  not(CLAUDE, "another folder", "/Users/dev/projects/example-org/other");
  not(CLAUDE, "a folder below it", `${FOLDER}/src`);
  not(CLAUDE, "the home folder", "~");
  not([...CLAUDE, "one", "two", "three", "four"], "scrolled past");
  not(["─".repeat(80), " Bash command", "", `   rm -rf ${FOLDER}/build`, "", " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again", "   3. No"], "a command");
  not(["─".repeat(80), " Do you want to make this edit to project/notes.md?", " ❯ 1. Yes", "   2. No"], "an edit");
  not(["─".repeat(80), " Hooks need review", ` ${FOLDER}`, " Hooks can run outside the sandbox after you trust them in this project.", " › 1. Trust all and continue", "   2. Continue without trusting"], "hooks");
  not([`Overwrite ${FOLDER}? Do you trust this folder? (y/n)`], "a letter");
});

function world({ screen = CLAUDE, deaf = 0, saved = { bots: [], jobs: [], runs: [] }, session = null } = {}) {
  const state = { skew: 0, session, status: undefined, lines: [...screen], pressed: [], pasted: [], deaf };
  const move = (by) => {
    const rows = state.lines, at = rows.findIndex(line => line.startsWith(" ❯ ")), next = at + by;
    if (!/^ {3}\S/.test(rows[next] ?? "")) return;
    rows[at] = `   ${rows[at].slice(3)}`;
    rows[next] = ` ❯ ${rows[next].slice(3)}`;
  };
  const device = {
    create: async (body) => { state.session = body.name; return { ok: true, agentStarted: true }; },
    close: async () => { state.session = null; },
    activity: async () => (state.session ? [{ session: state.session, active: true, command: "claude", ...(state.status ? { launch: { status: state.status } } : {}) }] : []),
    output: async () => (state.session ? [{ session: state.session, window: 0, activity: 1, command: "claude" }] : []),
    screen: async () => state.lines,
    paste: async (_host, _session, text) => { state.pasted.push(text); },
    press: async (_host, _session, keys) => {
      state.pressed.push(...keys);
      if (state.deaf > 0) { state.deaf--; return; }
      for (const key of keys) {
        if (key === "Down") move(1);
        else if (key === "Up") move(-1);
        else if (key === "Enter" && state.lines.some(line => line.startsWith(" ❯ Yes"))) { state.lines = ["❯ "]; state.status = "idle"; }
        else throw new Error(`pressed ${key} on the wrong option`);
      }
    },
    interrupt: async () => {}, extensions: async (_host, list) => Object.fromEntries(list.map(bot => [bot.id, "one"])), conversation: async () => { throw new Error("no store"); },
  };
  const bots = createBots({ store: { load: () => saved, save: () => {} }, device, around: { folder: async () => null, extensions: async () => ({ keyed: [], failed: [] }), memory: async () => null }, now: () => Date.now() + state.skew, log: () => {}, browserHere: () => true, settleScreen: async () => {}, pause: () => new Promise(resolve => setImmediate(resolve)) });
  const add = (extra) => bots.handle("/bots/save", { name: "Nightwatch", agent: { id: "claude", mode: "default" }, cwd: FOLDER, memory: "keep", ...extra }).id;
  const quiet = async () => { for (let turn = 0; turn < 200; turn++) await new Promise(resolve => setImmediate(resolve)); };
  return { bots, state, add, quiet, saved };
}

test("a bot goes past the question for the folder picked in the app", async () => {
  const { bots, state, add, quiet } = world();
  await bots.handle("/bots/open", { id: add({ trusted: true }) });
  await quiet();
  assert.deepEqual(state.pressed, ["Down", "Enter"]);
  assert.deepEqual(state.lines, ["❯ "]);
});

test("keys the agent did not take yet are sent again, and not without end", async () => {
  const late = world({ deaf: 1 });
  await late.bots.handle("/bots/open", { id: late.add({ trusted: true }) });
  await late.quiet();
  assert.deepEqual(late.state.pressed, ["Down", "Down", "Enter"]);
  const never = world({ deaf: 99 });
  await never.bots.handle("/bots/open", { id: never.add({ trusted: true }) });
  await never.quiet();
  assert.deepEqual(never.state.pressed, ["Down", "Down", "Down"]);
});

test("without the user's pick nothing is pressed", async () => {
  const { bots, state, add, quiet } = world();
  const id = add();
  await bots.handle("/bots/open", { id });
  await quiet();
  assert.deepEqual(state.pressed, []);
  assert.throws(() => add({ name: "Other", trusted: "yes" }), /Invalid bot request/);
  assert.equal("trusted" in bots.snapshot().bots[0], false);
});

test("a pick holds for that folder only", async () => {
  const { bots, state, add, quiet } = world();
  const id = add({ trusted: true });
  bots.handle("/bots/save", { id, name: "Nightwatch", agent: { id: "claude", mode: "default" }, host: "", cwd: "/Users/dev/projects/example-org/other", memory: "keep" });
  state.lines = CLAUDE.map(line => line.replace(FOLDER, "/Users/dev/projects/example-org/other"));
  await bots.handle("/bots/open", { id });
  await quiet();
  assert.deepEqual(state.pressed, []);
});

test("another account or agent in the same folder keeps the pick, another device does not", async () => {
  const change = async (fields) => {
    const { bots, state, add, quiet } = world();
    const id = add({ trusted: true });
    bots.handle("/bots/save", { id, name: "Nightwatch", agent: { id: "claude", mode: "default" }, host: "", cwd: FOLDER, memory: "keep", ...fields });
    await quiet();
    await bots.handle("/bots/open", { id });
    await quiet();
    return state.pressed;
  };
  assert.deepEqual(await change({ agent: { id: "claude", mode: "default", account: "/Users/dev/.claude-two" } }), ["Down", "Enter"]);
  assert.deepEqual(await change({ host: "studio" }), []);
});

test("a session that stood at the question before a restart goes on when it is opened, saved or given work", async () => {
  const before = world();
  const id = before.add();
  await before.bots.handle("/bots/open", { id });
  await before.quiet();
  assert.deepEqual(before.state.pressed, []);
  const again = (trusted) => { const saved = structuredClone(before.saved); saved.bots[0].trusted = trusted; return world({ saved, session: "Nightwatch" }); };

  const opened = again(true);
  await opened.bots.handle("/bots/open", { id });
  await opened.quiet();
  assert.deepEqual(opened.state.pressed, ["Down", "Enter"]);

  const kept = again(false);
  kept.bots.handle("/bots/save", { id, name: "Nightwatch", agent: { id: "claude", mode: "default" }, host: "", cwd: FOLDER, memory: "keep", trusted: true });
  await kept.quiet();
  assert.deepEqual(kept.state.pressed, ["Down", "Enter"]);

  const asked = again(true);
  asked.bots.handle("/bots/ask", { id, prompt: "Look around" });
  for (let step = 0; step < 4; step++) { asked.state.skew += 10_000; await asked.bots.tick(); await asked.quiet(); }
  assert.deepEqual(asked.state.pressed, ["Down", "Enter"]);
  assert.deepEqual(asked.state.pasted, ["Look around"]);

  const refused = again(false);
  await refused.bots.handle("/bots/open", { id });
  await refused.quiet();
  assert.deepEqual(refused.state.pressed, []);
});
