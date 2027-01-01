import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

// Questions Claude Code asks with a list of options, read from its screen and
// answered with the keys its panel takes. The screens are as the CLI draws
// them (2.1.358, 100 columns).

const define = (key, value) => Object.defineProperty(globalThis, key, { configurable: true, value });
const storage = new Map();
define("self", globalThis);
define("window", new EventTarget());
define("document", { hasFocus: () => true, visibilityState: "visible", addEventListener() {}, documentElement: { dataset: {}, style: { setProperty() {} } } });
define("navigator", { platform: "MacIntel", userAgent: "" });
define("localStorage", { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) });

const built = await build({
  stdin: {
    contents: `export * from "./src/terminal/permissionPrompts";
      export { answerPermission, createPermissionWatcher, usePermissionPrompts } from "./src/state/permissionPrompts";
      export { useNotifications } from "./src/state/notifications";
      export { answerRows } from "./src/terminal/agentReply";
      export { asksYesNo } from "./server/lib/agent-last-words.js";
      export { attachTile, holdTile, registerHoldTarget, tileHeld } from "./src/terminal/tileHold";`,
    resolveDir: process.cwd(), loader: "ts",
  },
  bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent", loader: { ".css": "empty" },
});
const app = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
const { answerPermission, answerRows, asksYesNo, createPermissionWatcher, detectPermissionPrompt, permissionAnswerPlan, permissionTitle, usePermissionPrompts, useNotifications } = app;

const DIVIDER = "─".repeat(100);
const HINT = "  ↑/↓ to navigate · enter to select · esc to cancel";
const DATABASES = [
  ["PostgreSQL", "Relational, already used by the billing service"],
  ["SQLite", "One file, nothing to run, fits a single server"],
  ["MongoDB", "Documents, needs a new service to run and back up"],
];
const listed = (options, selected = 0) => [...options, ["Type something else"]].flatMap(([label, detail], index) => [
  `  ${index === selected ? "❯" : " "} ${index + 1}. ${label}`, ...(detail ? [`       ${detail}`] : []),
]);
const one = (selected) => ["❯ ask-one", "", DIVIDER, "  Ask · Database", "", "  Which database should the API use?", "", ...listed(DATABASES, selected), "", HINT];
const read = (rows) => detectPermissionPrompt({ rows }, "claude");

test("a single question is read with its options and what each one means", () => {
  const prompt = read(one());
  assert.equal(prompt.kind, "question");
  assert.equal(permissionTitle(prompt), "Which database should the API use?");
  assert.deepEqual(prompt.choices.map(({ id, label, detail, role }) => ({ id, label, detail, role })), [
    { id: "1", label: "PostgreSQL", detail: DATABASES[0][1], role: "answer" },
    { id: "2", label: "SQLite", detail: DATABASES[1][1], role: "answer" },
    { id: "3", label: "MongoDB", detail: DATABASES[2][1], role: "answer" },
  ]);
  assert.deepEqual(permissionAnswerPlan(prompt, "2"), [{ kind: "send", data: "2" }]);
});

test("the key hint may wrap in a narrow pane", () => {
  const rows = one();
  rows.splice(-1, 1, "  ↑/↓ to navigate · enter to select ·", "  esc to cancel");
  assert.equal(read(rows)?.kind, "question");
});

test("text being typed in the terminal and look-alikes are left alone", () => {
  const typing = one(3);
  typing[typing.length - 1] = "  ↑/↓ to navigate · enter to submit · ctrl+g to edit in Vim · esc to cancel";
  assert.equal(read(typing), null, "the text field is open");
  assert.equal(read(one().filter((row) => row !== DIVIDER)), null, "no panel around it");
  assert.equal(read(one().slice(0, -1)), null, "no key hint");
  assert.equal(read([...one(), "", "> "]), null, "output after it");
  assert.equal(read(["Pick one:", "1. PostgreSQL", "2. SQLite", "", "> "]), null, "an ordinary list");
});

/** A stand-in for Claude Code's panel: draws the questions and takes keys like it. */
function fakeAgent(questions) {
  const state = { tab: 0, row: 0, ticks: questions.map(() => new Set()), answers: [], text: "", done: false, sent: [] };
  const question = () => questions[state.tab];
  const next = (answer) => {
    state.answers[state.tab] = answer;
    Object.assign(state, { tab: state.tab + 1, row: 0, text: "" });
    if (questions.length === 1) state.done = true;
  };
  const press = (key) => {
    state.sent.push(key);
    const current = question();
    if (!current) { if (key === "1") state.done = true; return; }
    const own = current.options.length;
    if (state.row === own && !current.multi && key !== "\r") { state.text += key; return; }
    if (key === "\u001b[B") state.row = Math.min(state.row + 1, current.multi ? own + 1 : own);
    else if (key === "\r") {
      if (current.multi && state.row === own + 1) next([...state.ticks[state.tab]].sort().map((index) => current.options[index][0]).join(", "));
      else if (!current.multi) next(state.row === own ? state.text : current.options[state.row][0]);
    } else if (/^\d$/.test(key)) {
      const index = Number(key) - 1;
      if (current.multi) { const ticks = state.ticks[state.tab]; if (!ticks.delete(index)) ticks.add(index); }
      else if (index === own) state.row = own;
      else next(current.options[index][0]);
    }
  };
  const rows = () => {
    if (state.done) return ["⏺ Thanks, I will go with that.", DIVIDER, "❯ ", DIVIDER];
    const several = questions.length > 1;
    const header = several ? `  Ask  ${questions.map((entry, index) => `${entry.topic}${state.answers[index] === undefined ? " " : " ✔"}`).join("  ")}  Submit` : `  Ask · ${questions[0].topic}`;
    const current = question();
    if (!current) return [DIVIDER, header, "", ...questions.map((entry, index) => `  ${entry.topic}:  ${state.answers[index]}`), "", "  ❯ 1. Submit answers", "    2. Cancel", "", "  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel"];
    const own = current.options.length;
    const mark = (index) => state.row === index ? "❯" : " ";
    const box = (index) => current.multi ? `[${state.ticks[state.tab].has(index) ? "✔" : " "}] ` : "";
    return [DIVIDER, header, "", `  ${current.question}`, "",
      ...current.options.flatMap(([label, detail], index) => [`  ${mark(index)} ${index + 1}. ${box(index)}${label}`, ...(detail ? [`           ${detail}`] : [])]),
      `  ${mark(own)} ${own + 1}. ${box(own)}${state.text || "Type something else"}`,
      ...(current.multi ? [`    ${mark(own + 1)} Submit`.replace("      Submit", "       Submit")] : []), "",
      `  ↑/↓ to navigate · ${several ? "←/→ to switch · " : ""}${current.multi ? "space to toggle" : state.row === own ? "enter to submit · ctrl+g to edit in Vim" : "enter to select"} · esc to cancel`];
  };
  return { state, rows, send: async (data) => { for (const key of data.match(/\u001b\[B|[\s\S]/g) ?? []) press(key); } };
}

const wait = async (what, until) => {
  const deadline = Date.now() + 4000;
  while (!until()) { if (Date.now() > deadline) throw new Error(`Timed out: ${what}`); await new Promise((resolve) => setTimeout(resolve, 20)); }
};
let tiles = 0;
function watch(t, questions) {
  const agent = fakeAgent(questions);
  const tileId = `question-tile-${++tiles}`;
  const screen = () => ({ rows: agent.rows() });
  let watcher;
  const target = {
    screen, freshScreen: async () => screen(), focused: () => false, paneLines: async () => agent.rows(),
    foreground: async () => ({ agent: "claude", panes: 1 }),
    send: async (data) => { await agent.send(data); watcher.schedule(); },
  };
  watcher = createPermissionWatcher(tileId, target);
  t.after(() => watcher.dispose());
  watcher.schedule();
  const pending = () => usePermissionPrompts.getState().pending[tileId];
  const notices = () => useNotifications.getState().items.filter((item) => item.target?.tileId === tileId);
  return { agent, tileId, pending, notices };
}

test("ticked options are submitted together, and only those", async (t) => {
  const checks = [["Unit tests"], ["Type check"], ["End to end"]];
  const { agent, tileId, pending, notices } = watch(t, [{ topic: "Checks", question: "Which checks should run before each release?", multi: true, options: checks }]);
  await wait("the question", pending);
  assert.equal(pending().prompt.choices.at(-1).role, "answer-submit");
  assert.equal(notices()[0].agent, "claude");
  assert.throws(() => permissionAnswerPlan(pending().prompt, "submit"), /Pick at least one/);
  agent.state.ticks[0].add(1);
  assert.equal(await answerPermission(tileId, pending().id, "submit", undefined, ["1", "3"]), "sent");
  assert.deepEqual(agent.state.answers, ["Unit tests, End to end"]);
  await wait("the prompt to go", () => !pending());
});

test("several questions are answered one after the other in one notice", async (t) => {
  const { agent, tileId, pending, notices } = watch(t, [
    { topic: "Database", question: "Which database should the API use?", options: DATABASES },
    { topic: "Hosting", question: "Where should it run?", options: [["One server"], ["Two regions"]] },
  ]);
  await wait("the first question", pending);
  const [{ id }] = notices();
  assert.deepEqual(pending().prompt.steps, { labels: ["Database", "Hosting"], done: 0 });
  assert.equal(await answerPermission(tileId, pending().id, "2"), "sent");
  await wait("the second question", () => pending()?.prompt.action === "Where should it run?");
  assert.equal(pending().prompt.steps.done, 1);
  assert.deepEqual(notices().map((item) => [item.id, item.title]), [[id, "Where should it run?"]]);
  assert.equal(await answerPermission(tileId, pending().id, "1"), "sent");
  await wait("the review", () => pending()?.prompt.action === "Submit these answers?");
  assert.match(pending().prompt.subject, /Database: SQLite\nHosting: One server/);
  assert.equal(await answerPermission(tileId, pending().id, "1"), "sent");
  await wait("the end", () => !pending());
  assert.equal(agent.state.done, true);
  assert.equal(notices().length, 1);
  assert.equal(notices()[0].action.outcome, "answered");
});

test("an answer the agent takes late counts as answered, one it never takes does not", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  t.mock.method(performance, "now", () => Date.now());
  const pass = async (ms) => {
    for (let left = ms; left > 0; left -= 50) {
      t.mock.timers.tick(50);
      for (let round = 0; round < 5; round++) await new Promise((resolve) => setImmediate(resolve));
    }
  };
  // The prompt leaves the screen this long after the answer went out.
  const outcomeWhenGoneAfter = async (ms) => {
    const tileId = `question-tile-${++tiles}`;
    let rows = one();
    const watcher = createPermissionWatcher(tileId, {
      screen: () => ({ rows }), freshScreen: async () => ({ rows }), focused: () => false, paneLines: async () => rows,
      foreground: async () => ({ agent: "claude", panes: 1 }), send: async () => {},
    });
    watcher.schedule();
    await pass(1000);
    assert.equal(await answerPermission(tileId, usePermissionPrompts.getState().pending[tileId].id, "2"), "sent");
    await pass(ms);
    rows = ["⏺ Thanks, I will go with that.", DIVIDER, "❯ ", DIVIDER];
    watcher.schedule();
    await pass(2000);
    assert.equal(usePermissionPrompts.getState().pending[tileId], undefined);
    watcher.dispose();
    return useNotifications.getState().items.find((item) => item.target?.tileId === tileId).action.outcome;
  };
  assert.equal(await outcomeWhenGoneAfter(1000), "answered");
  assert.equal(await outcomeWhenGoneAfter(4700), "answered", "it left just before the app stops waiting");
  assert.equal(await outcomeWhenGoneAfter(6000), "interrupted");
});

test("an answer counts as typed only when it stands alone in the agent's input", () => {
  assert.equal(answerRows(["❯ ls", "Yes, that works"], "Yes"), 0);
  assert.equal(answerRows(["│ ❯ Yes            │"], "Yes"), 1);
  assert.equal(answerRows(["› No", "⏺ Done", "› No  "], "No"), 2);
  assert.equal(answerRows(["❯ half a draftYes"], "Yes"), 0, "a draft is never sent along");
});

test("only a question that yes or no answers offers them", () => {
  for (const words of ["All 12 tests pass. Should I commit this?", "Ready to push?", "The build is green, do you want me to release it (0.4.0)?", "Testler geçti. Commit atayım mı?", "Bunu silmemi ister misin?", "İstersen yayınlayayım mı?", "Should I keep it or not?"]) assert.equal(asksYesNo(words), true, words);
  for (const words of ["Should I bump the minor version or only the patch?", "Which file should I change?", "Can you tell me what the port is?", "Minor mı yoksa patch mi?", "Hangisini silelim mi?", "Should I commit this? I will wait.", "Done."]) assert.equal(asksYesNo(words), false, words);
});

test("a hidden tile is attached for a hold and let go after it", async (t) => {
  let attached = false;
  let checks = 0;
  t.after(app.registerHoldTarget("held", { ready: () => attached, recheck: () => { checks++; setTimeout(() => { attached = app.tileHeld("held"); }, 30); } }));
  assert.equal(app.tileHeld("held"), false);
  assert.equal(await app.attachTile("held", 300), true);
  await wait("the release", () => !attached);
  assert.ok(checks >= 2);
  assert.equal(await app.attachTile("nowhere", 50, 200), false);
});
