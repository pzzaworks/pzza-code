import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  RESUME_SESSION, SESSION_AGENTS, SESSION_AGENT_IDS, agentCanAutoResume, agentCanContinue, agentForProgram, agentTakesPrompt, agentTakesSystem,
  defaultSessionAgentMode, sessionAgent, sessionAgentCommand, sessionAgentLaunch, sessionAgentMode, sessionAgentResumeAllowlist,
  agentBinaryAllowed, agentBinaryPathRules, sessionAgentResumeCommand, sessionPromptError, validSessionPrompt,
} from "../lib/session-agents.js";
import { NATIVE_CATALOG_PATH, nativeAgentCatalog } from "../../scripts/agent-catalog.mjs";

const execFileAsync = promisify(execFile);

// [agent, mode, new session, continuing, with the prompt "fix it"]; null where
// the agent cannot continue or take a prompt.
const COMMANDS = [
  ["claude","default","claude --permission-mode manual","claude -c --permission-mode manual","claude --permission-mode manual 'fix it'"],
  ["claude","acceptEdits","claude --permission-mode acceptEdits","claude -c --permission-mode acceptEdits","claude --permission-mode acceptEdits 'fix it'"],
  ["claude","plan","claude --permission-mode plan","claude -c --permission-mode plan","claude --permission-mode plan 'fix it'"],
  ["claude","auto","claude --permission-mode auto","claude -c --permission-mode auto","claude --permission-mode auto 'fix it'"],
  ["claude","dontAsk","claude --permission-mode dontAsk","claude -c --permission-mode dontAsk","claude --permission-mode dontAsk 'fix it'"],
  ["claude","bypass","claude --dangerously-skip-permissions","claude -c --dangerously-skip-permissions","claude --dangerously-skip-permissions 'fix it'"],
  ["codex","readOnly","codex --sandbox read-only --ask-for-approval on-request","codex resume --last --sandbox read-only --ask-for-approval on-request","codex --sandbox read-only --ask-for-approval on-request 'fix it'"],
  ["codex","default","codex --sandbox workspace-write --ask-for-approval on-request","codex resume --last --sandbox workspace-write --ask-for-approval on-request","codex --sandbox workspace-write --ask-for-approval on-request 'fix it'"],
  ["codex","auto","codex --approve-for-me","codex resume --last --approve-for-me","codex --approve-for-me 'fix it'"],
  ["codex","bypass","codex --dangerously-bypass-approvals-and-sandbox","codex resume --last --dangerously-bypass-approvals-and-sandbox","codex --dangerously-bypass-approvals-and-sandbox 'fix it'"],
  ["opencode","default","env 'OPENCODE_CONFIG_CONTENT={\"default_agent\":\"build\",\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"},\"agent\":{\"build\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' sh -c 'case $(\"$0\" --help 2>&1) in *--standalone*) exec \"$0\" --standalone \"$@\" ;; esac; exec \"$0\" --agent build \"$@\"' opencode","env 'OPENCODE_CONFIG_CONTENT={\"default_agent\":\"build\",\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"},\"agent\":{\"build\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' sh -c 'case $(\"$0\" --help 2>&1) in *--standalone*) exec \"$0\" --standalone \"$@\" ;; esac; exec \"$0\" --agent build \"$@\"' opencode -c","env 'OPENCODE_CONFIG_CONTENT={\"default_agent\":\"build\",\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"},\"agent\":{\"build\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' sh -c 'case $(\"$0\" --help 2>&1) in *--standalone*) exec \"$0\" --standalone \"$@\" ;; esac; exec \"$0\" --agent build \"$@\"' opencode --prompt 'fix it'"],
  ["opencode","plan","env 'OPENCODE_CONFIG_CONTENT={\"default_agent\":\"plan\",\"agent\":{\"build\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' sh -c 'case $(\"$0\" --help 2>&1) in *--standalone*) exec \"$0\" --standalone \"$@\" ;; esac; exec \"$0\" --agent plan \"$@\"' opencode","env 'OPENCODE_CONFIG_CONTENT={\"default_agent\":\"plan\",\"agent\":{\"build\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' sh -c 'case $(\"$0\" --help 2>&1) in *--standalone*) exec \"$0\" --standalone \"$@\" ;; esac; exec \"$0\" --agent plan \"$@\"' opencode -c","env 'OPENCODE_CONFIG_CONTENT={\"default_agent\":\"plan\",\"agent\":{\"build\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' sh -c 'case $(\"$0\" --help 2>&1) in *--standalone*) exec \"$0\" --standalone \"$@\" ;; esac; exec \"$0\" --agent plan \"$@\"' opencode --prompt 'fix it'"],
  ["opencode","auto","opencode --auto","opencode -c --auto","opencode --auto --prompt 'fix it'"],
  ["gemini","default","gemini --approval-mode default","gemini --resume latest --approval-mode default","gemini --approval-mode default -i 'fix it'"],
  ["gemini","autoEdit","gemini --approval-mode auto_edit","gemini --resume latest --approval-mode auto_edit","gemini --approval-mode auto_edit -i 'fix it'"],
  ["gemini","plan","gemini --approval-mode plan","gemini --resume latest --approval-mode plan","gemini --approval-mode plan -i 'fix it'"],
  ["gemini","yolo","gemini --approval-mode yolo","gemini --resume latest --approval-mode yolo","gemini --approval-mode yolo -i 'fix it'"],
  ["cursor","ask","cursor-agent --mode ask","cursor-agent --continue --mode ask","cursor-agent --mode ask 'fix it'"],
  ["cursor","default","cursor-agent","cursor-agent --continue","cursor-agent 'fix it'"],
  ["cursor","plan","cursor-agent --plan","cursor-agent --continue --plan","cursor-agent --plan 'fix it'"],
  ["cursor","force","cursor-agent --force","cursor-agent --continue --force","cursor-agent --force 'fix it'"],
  ["copilot","default","copilot","copilot --continue","copilot -i 'fix it'"],
  ["copilot","plan","copilot --plan","copilot --continue --plan","copilot --plan -i 'fix it'"],
  ["copilot","autopilot","copilot --autopilot","copilot --continue --autopilot","copilot --autopilot -i 'fix it'"],
  ["copilot","allowTools","copilot --allow-all-tools","copilot --continue --allow-all-tools","copilot --allow-all-tools -i 'fix it'"],
  ["copilot","yolo","copilot --yolo","copilot --continue --yolo","copilot --yolo -i 'fix it'"],
  ["pi","readOnly","pi --tools read,grep,find,ls","pi --continue --tools read,grep,find,ls","pi --tools read,grep,find,ls -- 'fix it'"],
  ["pi","default","pi","pi --continue","pi -- 'fix it'"],
  ["cline","ask","cline --auto-approve false","cline --id @SESSION@ --auto-approve false","cline --auto-approve false -i 'fix it'"],
  ["cline","plan","cline --auto-approve false -p","cline --id @SESSION@ --auto-approve false -p","cline --auto-approve false -p -i 'fix it'"],
  ["cline","yolo","cline -y","cline --id @SESSION@ -y","cline -y -i 'fix it'"],
  ["goose","approve","env GOOSE_MODE=approve goose session","env GOOSE_MODE=approve goose session --resume --session-id @SESSION@","env GOOSE_MODE=approve goose run -s -t 'fix it'"],
  ["goose","smartApprove","env GOOSE_MODE=smart_approve goose session","env GOOSE_MODE=smart_approve goose session --resume --session-id @SESSION@","env GOOSE_MODE=smart_approve goose run -s -t 'fix it'"],
  ["goose","chat","env GOOSE_MODE=chat goose session","env GOOSE_MODE=chat goose session --resume --session-id @SESSION@","env GOOSE_MODE=chat goose run -s -t 'fix it'"],
  ["goose","auto","env GOOSE_MODE=auto goose session","env GOOSE_MODE=auto goose session --resume --session-id @SESSION@","env GOOSE_MODE=auto goose run -s -t 'fix it'"],
  ["antigravity","default","agy","agy -c","agy -i 'fix it'"],
  ["antigravity","acceptEdits","agy --mode accept-edits","agy -c --mode accept-edits","agy --mode accept-edits -i 'fix it'"],
  ["antigravity","plan","agy --mode plan","agy -c --mode plan","agy --mode plan -i 'fix it'"],
  ["antigravity","bypass","agy --dangerously-skip-permissions","agy -c --dangerously-skip-permissions","agy --dangerously-skip-permissions -i 'fix it'"],
  ["qwen","default","qwen --approval-mode default","qwen --continue --approval-mode default","qwen --approval-mode default -i 'fix it'"],
  ["qwen","plan","qwen --approval-mode plan","qwen --continue --approval-mode plan","qwen --approval-mode plan -i 'fix it'"],
  ["qwen","autoEdit","qwen --approval-mode auto-edit","qwen --continue --approval-mode auto-edit","qwen --approval-mode auto-edit -i 'fix it'"],
  ["qwen","auto","qwen --approval-mode auto","qwen --continue --approval-mode auto","qwen --approval-mode auto -i 'fix it'"],
  ["qwen","yolo","qwen --approval-mode yolo","qwen --continue --approval-mode yolo","qwen --approval-mode yolo -i 'fix it'"],
  ["crush","default","crush","crush --continue",null],
  ["crush","yolo","crush -y","crush --continue -y",null],
  ["kilo","default","env 'KILO_CONFIG_CONTENT={\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"},\"agent\":{\"code\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' kilo","env 'KILO_CONFIG_CONTENT={\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"},\"agent\":{\"code\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' kilo --continue","env 'KILO_CONFIG_CONTENT={\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"},\"agent\":{\"code\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' kilo --prompt 'fix it'"],
  ["kilo","auto","kilo --auto","kilo --continue --auto","kilo --auto --prompt 'fix it'"],
  ["grok","default","grok","grok -c","grok 'fix it'"],
  ["grok","alwaysApprove","grok --always-approve","grok -c --always-approve","grok --always-approve 'fix it'"],
  ["amp","default","amp",null,null],
  ["droid","default","droid","droid --resume --last","droid 'fix it'"],
  ["droid","autoLow","droid --auto low","droid --resume --last --auto low","droid --auto low 'fix it'"],
  ["droid","autoMedium","droid --auto medium","droid --resume --last --auto medium","droid --auto medium 'fix it'"],
  ["droid","autoHigh","droid --auto high","droid --resume --last --auto high","droid --auto high 'fix it'"],
  ["kiro","default","kiro-cli chat","kiro-cli chat --resume",null],
  ["kiro","trustAll","kiro-cli chat --trust-all-tools","kiro-cli chat --resume --trust-all-tools",null],
  ["codebuddy","default","codebuddy --permission-mode default","codebuddy -c --permission-mode default","codebuddy --permission-mode default 'fix it'"],
  ["codebuddy","acceptEdits","codebuddy --permission-mode acceptEdits","codebuddy -c --permission-mode acceptEdits","codebuddy --permission-mode acceptEdits 'fix it'"],
  ["codebuddy","plan","codebuddy --permission-mode plan","codebuddy -c --permission-mode plan","codebuddy --permission-mode plan 'fix it'"],
  ["codebuddy","bypass","codebuddy -y","codebuddy -c -y","codebuddy -y 'fix it'"],
  ["kimi","default","kimi","kimi --continue",null],
  ["kimi","plan","kimi --plan","kimi --continue --plan",null],
  ["kimi","yolo","kimi --yolo","kimi --continue --yolo",null],
  ["kimi","auto","kimi --auto","kimi --continue --auto",null],
  ["devin","normal","devin --permission-mode normal","devin --continue --permission-mode normal","devin --permission-mode normal -- 'fix it'"],
  ["devin","acceptEdits","devin --permission-mode accept-edits","devin --continue --permission-mode accept-edits","devin --permission-mode accept-edits -- 'fix it'"],
  ["devin","smart","devin --permission-mode smart","devin --continue --permission-mode smart","devin --permission-mode smart -- 'fix it'"],
  ["devin","dangerous","devin --permission-mode dangerous","devin --continue --permission-mode dangerous","devin --permission-mode dangerous -- 'fix it'"],
  ["vibe","ask","vibe --agent ask","vibe --continue --agent ask","vibe --agent ask 'fix it'"],
  ["vibe","default","vibe","vibe --continue","vibe 'fix it'"],
  ["vibe","smartApprove","vibe --agent smart-approve","vibe --continue --agent smart-approve","vibe --agent smart-approve 'fix it'"],
  ["vibe","autoApprove","vibe --auto-approve","vibe --continue --auto-approve","vibe --auto-approve 'fix it'"],
  ["aider","ask","aider --chat-mode ask","aider --restore-chat-history --chat-mode ask",null],
  ["aider","default","aider","aider --restore-chat-history",null],
  ["aider","architect","aider --architect --no-auto-accept-architect","aider --restore-chat-history --architect --no-auto-accept-architect",null],
  ["aider","yes","aider --yes-always","aider --restore-chat-history --yes-always",null],
  ["warp","default","warp",null,null],
  ["warp","autoApprove","warp --auto-approve",null,null],
  ["auggie","default","auggie","auggie --continue","auggie 'fix it'"],
  ["letta","standard","letta --new --permission-mode standard","letta --permission-mode standard",null],
  ["letta","acceptEdits","letta --new --permission-mode acceptEdits","letta --permission-mode acceptEdits",null],
  ["letta","yolo","letta --new --yolo","letta --yolo",null],
  ["qoder","default","qodercli --permission-mode default","qodercli -c --permission-mode default","qodercli --permission-mode default -i 'fix it'"],
  ["qoder","plan","qodercli --permission-mode plan","qodercli -c --permission-mode plan","qodercli --permission-mode plan -i 'fix it'"],
  ["qoder","acceptEdits","qodercli --permission-mode accept_edits","qodercli -c --permission-mode accept_edits","qodercli --permission-mode accept_edits -i 'fix it'"],
  ["qoder","bypass","qodercli --yolo","qodercli -c --yolo","qodercli --yolo -i 'fix it'"],
  ["forgecode","muse","forge --agent muse","forge --conversation-id @SESSION@ --agent muse",null],
  ["forgecode","sage","forge --agent sage","forge --conversation-id @SESSION@ --agent sage",null],
  ["forgecode","forge","forge --agent forge","forge --conversation-id @SESSION@ --agent forge",null],
  ["rovodev","default","acli rovodev run","acli rovodev run --restore",null],
  ["rovodev","yolo","acli rovodev run --yolo","acli rovodev run --restore --yolo",null],
  ["junie","default","junie","junie --resume","junie --prompt 'fix it'"],
  ["junie","brave","junie --brave","junie --resume --brave","junie --brave --prompt 'fix it'"],
];

test("every catalog agent and mode builds the expected launch, continue and prompt commands", () => {
  const covered = SESSION_AGENTS.flatMap(agent => agent.modes.map(mode => `${agent.id}/${mode.id}`));
  assert.deepEqual(COMMANDS.map(([agent, mode]) => `${agent}/${mode}`), covered);
  for (const [id, mode, launch, resume, prompt] of COMMANDS) {
    const agent = sessionAgent(id);
    assert.equal(sessionAgentCommand({ id, mode }), launch, `${id}/${mode}`);
    if (resume === null) assert.throws(() => sessionAgentCommand({ id, mode, resume: true }), `${id} cannot continue`);
    else assert.equal(sessionAgentCommand({ id, mode, resume: true }, resume.includes(RESUME_SESSION)), resume, `${id}/${mode} continue`);
    // A resume-by-id command is built only for a restore, never from a request.
    if (resume?.includes(RESUME_SESSION)) assert.throws(() => sessionAgentCommand({ id, mode, resume: true }), `${id} continues only in a restore`);
    if (prompt === null) assert.throws(() => sessionAgentCommand({ id, mode, prompt: "fix it" }), `${id} takes no prompt`);
    else assert.equal(sessionAgentCommand({ id, mode, prompt: "fix it" }), prompt, `${id}/${mode} prompt`);
    // Resumed by id only in a restore (the id is read then): not offered as "continue".
    assert.equal(agentCanContinue(agent), resume !== null && !resume.includes(RESUME_SESSION));
    assert.equal(agentTakesPrompt(agent), prompt !== null);
  }
});

test("the safe default mode of every agent asks, or cannot change anything", () => {
  const safe = mode => ["ask", "restricted"].includes(mode.approval);
  for (const agent of SESSION_AGENTS) {
    const mode = defaultSessionAgentMode(agent);
    assert.equal(mode.id, agent.defaultMode, `${agent.id} names a real default mode`);
    // Amp has no mode that asks, so its only mode is tagged for what it does.
    if (!agent.modes.some(safe)) {
      assert.equal(agent.id, "amp", `${agent.id} has no safe mode`);
      assert.equal(mode.approval, "bypass");
      continue;
    }
    assert.ok(safe(mode), `${agent.id} default is ${mode.approval}`);
    const words = [...mode.args, ...Object.values(mode.env ?? {})].join(" ");
    assert.doesNotMatch(words, /dangerous|bypass|skip-permissions|yolo|--force|--auto(?![-\w])|always-approve|trust-all|--brave|-y\b|"allow"/i, agent.id);
  }
  // CLIs whose own default does not ask get it spelled out on the command line.
  assert.equal(sessionAgentCommand({ id: "claude", mode: "default" }), "claude --permission-mode manual");
  assert.equal(sessionAgentCommand({ id: "codex", mode: sessionAgent("codex").defaultMode }), "codex --sandbox read-only --ask-for-approval on-request");
  assert.equal(sessionAgentCommand({ id: "cline", mode: "ask" }), "cline --auto-approve false");
  assert.equal(sessionAgentCommand({ id: "goose", mode: "approve" }), "env GOOSE_MODE=approve goose session");
  assert.equal(sessionAgentCommand({ id: "codebuddy", mode: "default" }), "codebuddy --permission-mode default");
  assert.equal(sessionAgentCommand({ id: "qoder", mode: "default" }), "qodercli --permission-mode default");
  assert.equal(sessionAgentCommand({ id: "devin", mode: "normal" }), "devin --permission-mode normal");
  // A per-agent permission in the user's config would outrank a global "ask",
  // so the inline config sets the default agent's rules too.
  const inline = (id, key) => JSON.parse(sessionAgent(id).modes.find(mode => mode.id === sessionAgent(id).defaultMode).env[key]);
  const ask = { edit: "ask", bash: "ask", webfetch: "ask" };
  assert.deepEqual(inline("opencode", "OPENCODE_CONFIG_CONTENT"), { default_agent: "build", permission: ask, agent: { build: { permission: ask } } });
  // Release 2 has no --agent; it opens in the config's default agent, on a server of its own that reads this config.
  assert.match(sessionAgentCommand({ id: "opencode", mode: "default" }), /\*--standalone\*\) exec "\$0" --standalone "\$@" ;; esac; exec "\$0" --agent build "\$@"' opencode$/);
  assert.deepEqual(inline("kilo", "KILO_CONFIG_CONTENT"), { permission: ask, agent: { code: { permission: ask } } });
  // Agents whose own default edits without asking start in a mode that cannot.
  assert.equal(sessionAgentCommand({ id: "cursor", mode: sessionAgent("cursor").defaultMode }), "cursor-agent --mode ask");
  assert.equal(sessionAgentCommand({ id: "aider", mode: sessionAgent("aider").defaultMode }), "aider --chat-mode ask");
  for (const [id, mode] of [["cursor", "default"], ["aider", "default"], ["codex", "default"], ["claude", "dontAsk"]]) {
    assert.equal(sessionAgentMode(sessionAgent(id), mode).approval, "auto", `${id}/${mode}`);
  }
  assert.equal(sessionAgentMode(sessionAgent("aider"), "architect").approval, "ask");
  assert.match(sessionAgentCommand({ id: "aider", mode: "architect" }), /--no-auto-accept-architect$/);
  // Agents without approval prompts start where they cannot change files.
  assert.equal(sessionAgent("pi").defaultMode, "readOnly");
  assert.equal(sessionAgent("forgecode").defaultMode, "muse");
});

test("the catalog is plain fixed data that types safely into a shell", () => {
  assert.equal(new Set(SESSION_AGENT_IDS).size, SESSION_AGENTS.length);
  assert.equal(SESSION_AGENTS.length, 29);
  assert.deepEqual(SESSION_AGENTS.filter(agent => agent.tier === 2).map(agent => agent.id), ["vibe", "aider", "warp", "auggie", "letta", "qoder", "forgecode", "rovodev", "junie"]);
  const word = /^[A-Za-z0-9_@%+=:,./-]+$/;
  for (const agent of SESSION_AGENTS) {
    assert.match(agent.id, /^[a-z][a-z0-9-]*$/);
    assert.match(agent.command, /^[a-z][a-z0-9-]*$/);
    assert.ok(agent.binaries.includes(agent.command), `${agent.id} looks for the binary it types`);
    assert.match(agent.homepage, /^https:\/\//);
    assert.ok(agent.install.length > 0, `${agent.id} has an install hint`);
    assert.ok(agent.vendor && agent.label);
    assert.equal(new Set(agent.modes.map(mode => mode.id)).size, agent.modes.length);
    for (const token of [...agent.baseArgs, ...agent.freshArgs, ...agent.resume.args, ...agent.modes.flatMap(mode => mode.args), ...(agent.prompt.baseArgs ?? [])]) {
      assert.match(token, word, `${agent.id}: ${token}`);
    }
    for (const mode of agent.modes) for (const [key, value] of Object.entries(mode.env ?? {})) {
      assert.match(key, /^[A-Z][A-Z0-9_]*$/);
      assert.doesNotMatch(value, /['\n\r]/);
    }
    if (agent.prompt.style === "flag") assert.match(agent.prompt.flag, /^-/);
    for (const name of [...agent.detect.names, ...agent.detect.programs]) assert.match(name, /^[A-Za-z0-9._-]+$/);
    for (const pattern of [...(agent.detect.paths ?? []), ...(agent.detect.entries ?? []), ...Object.values(agent.detect.requireArgs ?? {})]) assert.doesNotThrow(() => new RegExp(pattern));
    for (const path of agent.storage.paths) assert.ok(path.length > 0);
  }
  // `agent` is both Cursor's and Grok Build's binary: neither types or detects it by that name.
  assert.ok(SESSION_AGENTS.every(agent => agent.command !== "agent" && !agent.detect.names.includes("agent")));
});

test("every agent names its compact command, or none, as one fixed slash command", () => {
  const commands = Object.fromEntries(SESSION_AGENTS.map(agent => [agent.id, agent.compact?.command ?? null]));
  assert.deepEqual(commands, {
    claude: "/compact", codex: "/compact", opencode: "/compact", gemini: "/compress", cursor: null, copilot: "/compact",
    pi: "/compact", cline: "/compact", goose: "/compact", antigravity: "/compact", qwen: "/compress", crush: null,
    kilo: "/compact", grok: "/compact", amp: null, droid: "/compress", kiro: "/compact", codebuddy: "/compact",
    kimi: "/compact", devin: "/compact", vibe: "/compact", aider: null, warp: "/compact", auggie: "/compact",
    letta: "/compact", qoder: "/compact", forgecode: "/compact", rovodev: null, junie: "/compress",
  });
  for (const agent of SESSION_AGENTS) {
    assert.ok(Object.hasOwn(agent, "compact"), `${agent.id} says whether it can compact`);
    if (agent.compact === null) continue;
    // Typed literally into the pane: one word, no arguments, nothing a shell or tmux would read.
    assert.deepEqual(Object.keys(agent.compact), ["command"]);
    assert.match(agent.compact.command, /^\/[a-z][a-z-]*$/);
  }
});

test("starting prompts keep their lines and can never become a flag", () => {
  for (const prompt of ["fix the login bug", "two\nlines", "tab\tinside", "C:\\Users\\me"]) assert.ok(validSessionPrompt(prompt), prompt);
  for (const prompt of ["", "   ", "x".repeat(4001), 42, "bell\u0007", "escape\u001b[A", "return\r", "line separator"]) {
    assert.ok(!validSessionPrompt(prompt), JSON.stringify(prompt));
    assert.throws(() => sessionAgentCommand({ id: "claude", mode: "default", prompt }));
  }
  assert.equal(sessionAgentCommand({ id: "codex", mode: "default", prompt: "it's $(whoami) `id`" }), "codex --sandbox workspace-write --ask-for-approval on-request 'it'\\''s $(whoami) `id`'");
  // fish reads \' inside single quotes as an escaped quote, which would end the
  // quoting early and run the rest, so no backslash ever reaches the shell.
  for (const prompt of ["x\\' ; touch /tmp/pwned ; echo \\'", "C:\\Users\\me", "trailing\\", "\\"]) {
    assert.match(sessionAgentCommand({ id: "claude", mode: "default", prompt }), /^claude --permission-mode manual "\$\(printf %s [A-Za-z0-9+/=]+ \| base64 --decode\)"$/);
  }
  assert.equal(sessionPromptError("fix the login bug"), null);
  // goose continues only by id in a restore: never from a request, with or without a prompt.
  assert.throws(() => sessionAgentCommand({ id: "goose", mode: "approve", resume: true, prompt: "x" }), /cannot continue/);
  for (const value of [null, "claude", { id: "claude" }, { id: "claude", mode: "yolo" }, { id: "bash", mode: "default" }, { id: "codex", mode: "default", args: "--x" }, { id: "claude", mode: "default", resume: "yes" }]) {
    assert.throws(() => sessionAgentCommand(value));
  }
});

test("lines, backslashes and lists reach the agent as they were written", async () => {
  const shells = [["/bin/sh"], ["/bin/dash"], ["/bin/bash"], ["/bin/zsh", "-f"], ["/opt/homebrew/bin/fish", "--no-config"], ["/usr/bin/fish", "--no-config"]].filter(([file]) => existsSync(file));
  for (const prompt of ["Match \\d+\\.\\d+ in C:\\logs\\", "Fix these:\n- the login test\n\t- on $HOME and `id`", "x\\' ; exit 9 ; echo \\'"]) {
    const line = sessionAgentCommand({ id: "claude", mode: "default", prompt }).replace(/^claude --permission-mode manual /, "printf '%s' ");
    for (const [file, ...flags] of shells) assert.equal((await execFileAsync(file, [...flags, "-c", line], { timeout: 5000 })).stdout, prompt, file);
  }
  // A list starts with "-", which an agent would read as a flag.
  for (const agent of SESSION_AGENTS.filter(agentTakesPrompt)) {
    const { argv } = sessionAgentLaunch({ id: agent.id, mode: agent.modes[0].id, prompt: "--yolo now" });
    assert.ok(argv.includes("\n--yolo now") && !argv.includes("--yolo now"), agent.id);
  }
});

// csh and tcsh expand history on "!" even inside single quotes, and do so for
// `-c` too, so a login shell of that family would rewrite or reject the prompt.
const LOGIN_SHELLS = [["/bin/sh"], ["/bin/dash"], ["/bin/bash"], ["/bin/zsh", "-f"], ["/bin/tcsh", "-f"], ["/bin/csh", "-f"]].filter(([file]) => existsSync(file));
const CSH_SHELLS = LOGIN_SHELLS.filter(([file]) => /csh$/.test(file));

test("starting prompts with ! reach the agent unchanged in every login shell", { skip: CSH_SHELLS.length === 0 && "no csh-family shell installed" }, async () => {
  const prompts = ["fix it!", "it's !ls and !! and !$ then !-1", "a!b", "!important"];
  assert.equal(sessionAgentCommand({ id: "claude", mode: "default", prompt: "fix it!" }), "claude --permission-mode manual 'fix it'\\!''");
  // The plain single-quoted form is what history expansion breaks.
  await assert.rejects(execFileAsync(CSH_SHELLS[0][0], [...CSH_SHELLS[0].slice(1), "-c", "printf '%s\\n' 'a!b'"]), /Event not found/);
  for (const prompt of prompts) {
    const command = sessionAgentCommand({ id: "claude", mode: "default", prompt });
    const line = command.replace(/^claude /, "printf '%s\\n' ");
    for (const [file, ...flags] of LOGIN_SHELLS) {
      const { stdout } = await execFileAsync(file, [...flags, "-c", line], { timeout: 5000 });
      assert.deepEqual(stdout.split("\n").slice(0, -1), ["--permission-mode", "manual", prompt], `${file}: ${prompt}`);
    }
  }
});

test("restarted terminals resume only agents whose last conversation is per folder", () => {
  for (const agent of SESSION_AGENTS) {
    const command = sessionAgentResumeCommand(agent.id);
    if (!agentCanAutoResume(agent)) {
      assert.equal(command, null, agent.id);
      continue;
    }
    assert.ok(agent.resume.scope === "directory" || agent.resume.lookup, agent.id);
    assert.equal(command, sessionAgentCommand({ id: agent.id, mode: agent.defaultMode, resume: true }, true));
    for (const mode of agent.modes) assert.equal(sessionAgentResumeCommand(agent.id, { id: agent.id, mode: mode.id }), sessionAgentCommand({ id: agent.id, mode: mode.id, resume: true }, true));
    // Recorded as another agent, or with a mode the catalog no longer has: the default mode.
    assert.equal(sessionAgentResumeCommand(agent.id, { id: agent.id === "claude" ? "codex" : "claude", mode: "bypass" }), command);
    assert.equal(sessionAgentResumeCommand(agent.id, { id: agent.id, mode: "unknown" }), command);
  }
  // No safe way to tell which conversation a folder ran: left at the shell.
  for (const id of ["amp", "warp", "cursor", "auggie", "junie"]) assert.equal(sessionAgentResumeCommand(id), null, id);
  assert.equal(sessionAgentResumeCommand("goose"), "env GOOSE_MODE=approve goose session --resume --session-id @SESSION@");
  assert.equal(sessionAgentResumeCommand("copilot"), "copilot --continue");
  assert.equal(sessionAgentResumeCommand("gemini"), "gemini --resume latest --approval-mode default");
  assert.throws(() => sessionAgentResumeCommand("bash"));
});

test("saved choices with the original agent and mode ids still resolve", () => {
  const saved = { claude: ["default", "acceptEdits", "plan", "auto", "bypass"], codex: ["default", "readOnly", "auto", "bypass"], opencode: ["default", "plan", "auto"] };
  for (const [id, modes] of Object.entries(saved)) {
    const agent = sessionAgent(id);
    assert.ok(agent, id);
    for (const mode of modes) assert.equal(sessionAgentMode(agent, mode).id, mode, `${id}/${mode}`);
    assert.equal(sessionAgentMode(agent, "gone").id, agent.defaultMode);
  }
  assert.equal(sessionAgentResumeCommand("claude", { id: "claude", mode: "default" }), "claude -c --permission-mode manual");
  assert.equal(sessionAgentResumeCommand("codex", { id: "codex", mode: "readOnly" }), "codex resume --last --sandbox read-only --ask-for-approval on-request");
  assert.equal(sessionAgent("cursor-agent"), undefined);
});

test("the native restore allowlist matches the catalog and fits its length limit", () => {
  assert.equal(readFileSync(NATIVE_CATALOG_PATH, "utf8"), nativeAgentCatalog(), "run node scripts/agent-catalog.mjs");
  const allowlist = sessionAgentResumeAllowlist();
  assert.ok(allowlist.length > 0);
  for (const entry of allowlist) {
    assert.ok(entry.command.length <= 512, entry.command);
    assert.ok(entry.programs.length > 0 || entry.lookup, entry.command);
    assert.ok(agentCanAutoResume(sessionAgent(entry.agent)));
  }
  assert.ok(!allowlist.some(entry => entry.command === "claude -c"), "plain claude starts in auto mode");
  // Claude, whose running conversation the app records per pane, carries
  // the same mode reopening one conversation by its id; no other agent does.
  for (const entry of allowlist) {
    if (entry.agent !== "claude") {
      assert.equal(entry.byId, null, entry.command);
      continue;
    }
    assert.deepEqual(entry.byId, { command: entry.command.replace(/^claude -c /, `claude --resume ${RESUME_SESSION} `), rule: "claude" });
    const uuid = "0b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a41";
    const mode = sessionAgent("claude").modes.find(item => entry.command.endsWith(item.args.join(" ")));
    assert.equal(entry.byId.command.replace(RESUME_SESSION, uuid), sessionAgentCommand({ id: "claude", mode: mode.id, session: uuid }));
  }
  assert.equal(allowlist.filter(entry => entry.byId).length, sessionAgent("claude").modes.length);
});

test("tmux pane commands map to an agent only when unambiguous", () => {
  assert.equal(agentForProgram("claude"), "claude");
  assert.equal(agentForProgram("kiro-cli"), "kiro");
  assert.equal(agentForProgram("vibe-rs"), "vibe");
  assert.equal(agentForProgram("/opt/homebrew/bin/codex"), "codex");
  for (const name of ["agent", "goose", "forge", "amp", "python3", "zsh", "", undefined]) assert.equal(agentForProgram(name), undefined, String(name));
});

test("binary lookups tell agents from same-named tools with plain path fragments", () => {
  // Every detect path rule converts to a fragment that matches like its regex.
  const samples = ["/Users/me/.foundry/bin/forge", "/opt/homebrew/Cellar/goose/3.26.0/bin/goose", "/opt/homebrew/Cellar/ampcode/1/bin/amp",
    "/Users/me/.amp/bin/amp", "/Users/me/.amp/bin/amp-old", "/opt/homebrew/lib/node_modules/@ampcode/cli/bin/amp", "/Applications/Warp.app/Contents/MacOS/warp",
    "/Users/me/.grok/bin/grok", "/usr/local/lib/grok-native", "/opt/homebrew/bin/forge", "/WarpXapp/warp"];
  for (const agent of SESSION_AGENTS) {
    const rules = agentBinaryPathRules(agent);
    for (const [patterns, fragments] of [[agent.detect.excludePaths ?? [], rules.exclude], [agent.detect.requirePaths ?? [], rules.require]]) {
      assert.equal(fragments.length, patterns.length, agent.id);
      patterns.forEach((pattern, index) => {
        const fragment = fragments[index];
        for (const sample of samples) {
          const plain = fragment.end ? sample.endsWith(fragment.text) : sample.includes(fragment.text);
          assert.equal(plain, new RegExp(pattern).test(sample), `${agent.id}: ${pattern} on ${sample}`);
        }
      });
    }
  }
  const forge = sessionAgent("forgecode");
  assert.ok(!agentBinaryAllowed(forge, ["/Users/me/.foundry/bin/forge", "/Users/me/.foundry/bin/forge"]));
  assert.ok(agentBinaryAllowed(forge, ["/opt/homebrew/bin/forge", "/opt/homebrew/lib/node_modules/forgecode/bin/forge"]));
  // The resolved path counts as well as the one on PATH.
  assert.ok(!agentBinaryAllowed(sessionAgent("goose"), ["/opt/homebrew/bin/goose", "/opt/homebrew/Cellar/goose/3.26.0/bin/goose"]));
  assert.ok(!agentBinaryAllowed(sessionAgent("amp"), ["/opt/homebrew/bin/amp", "/opt/homebrew/Cellar/amp/0.7.0/bin/amp"]));
  assert.ok(agentBinaryAllowed(sessionAgent("amp"), ["/opt/homebrew/bin/amp", "/opt/homebrew/Cellar/ampcode/1/bin/amp"]));
  assert.ok(agentBinaryAllowed(sessionAgent("claude"), ["/anywhere/claude"]));
  // The native catalog carries the same fragments.
  const native = JSON.parse(nativeAgentCatalog()).agents.find(agent => agent.id === "forgecode");
  assert.deepEqual(native.excludePaths, [{ text: "/.foundry/", end: false }]);
});

test("a past conversation reopens by its id only in the agent's own id shape", async () => {
  const { sessionAgentResumeIdCommand, validAgentSessionId } = await import("../lib/session-agents.js");
  const uuid = "0b1c2d3e-4f50-4a61-8b72-9c8d7e6f5a41";
  const expected = {
    claude: [uuid, "default", `claude --resume ${uuid} --permission-mode manual`],
    codex: [uuid, "readOnly", `codex resume ${uuid} --sandbox read-only --ask-for-approval on-request`],
    opencode: ["ses_0123456789abCDEFGHIJKLMNop", "plan", "env 'OPENCODE_CONFIG_CONTENT={\"default_agent\":\"plan\",\"agent\":{\"build\":{\"permission\":{\"edit\":\"ask\",\"bash\":\"ask\",\"webfetch\":\"ask\"}}}}' sh -c 'case $(\"$0\" --help 2>&1) in *--standalone*) exec \"$0\" --standalone \"$@\" ;; esac; exec \"$0\" --agent plan \"$@\"' opencode --session ses_0123456789abCDEFGHIJKLMNop"],
    gemini: [uuid, null, `gemini --resume ${uuid}`],
    pi: [uuid, "readOnly", `pi --session ${uuid} --tools read,grep,find,ls`],
    cline: ["1794700000000_ab12c", "ask", "cline --id 1794700000000_ab12c --auto-approve false"],
    goose: ["20261114_12", "approve", "env GOOSE_MODE=approve goose session --resume --session-id 20261114_12"],
    qwen: [uuid, null, `qwen --resume ${uuid}`],
    crush: [uuid, null, `crush --session ${uuid}`],
    kilo: ["ses_0123456789abCDEF", null, "kilo --session ses_0123456789abCDEF"],
    kiro: [uuid, null, `kiro-cli chat --resume-id ${uuid}`],
    forgecode: [uuid, "muse", `forge --conversation-id ${uuid} --agent muse`],
  };
  const withById = SESSION_AGENTS.filter(agent => agent.resume.byId);
  assert.deepEqual(withById.map(agent => agent.id).sort(), Object.keys(expected).sort());
  for (const agent of withById) {
    const [session, modeId, command] = expected[agent.id];
    assert.ok(agent.resume.byId.args.includes(RESUME_SESSION), agent.id);
    const mode = modeId ?? agent.defaultMode;
    const line = sessionAgentCommand({ id: agent.id, mode, session });
    if (modeId) assert.equal(line, command);
    else assert.ok(line.includes(command.split(" ").slice(1).join(" ")), `${agent.id}: ${line}`);
    assert.equal(validAgentSessionId(agent, session), true);
    // Ids that could inject, read as a flag, or are the wrong shape are refused.
    for (const bad of ["$(id)", `${session}; rm -rf ~`, "-x", `-${session}`, `${session}\n`, `${session} --help`, "", "a".repeat(200), session.slice(0, -1) + "!"]) {
      assert.throws(() => sessionAgentCommand({ id: agent.id, mode, session: bad }), /conversation id/, `${agent.id} ${JSON.stringify(bad)}`);
    }
    assert.throws(() => sessionAgentCommand({ id: agent.id, mode, session: 42 }), /conversation id/);
    assert.throws(() => sessionAgentCommand({ id: agent.id, mode, session, resume: true }), /without continuing/);
  }
  assert.throws(() => sessionAgentCommand({ id: "claude", mode: "default", session: uuid, prompt: "fix it" }), /without continuing/);
  assert.throws(() => sessionAgentCommand({ id: "droid", mode: sessionAgent("droid").defaultMode, session: uuid }), /cannot reopen/);
  assert.throws(() => sessionAgentCommand({ id: "claude", mode: "default", session: "20261114_12" }), /conversation id/);
  // Accounts still apply; the folder is changed into first, quoted.
  assert.equal(sessionAgentCommand({ id: "claude", mode: "plan", session: uuid, account: "/Users/dev/.claude-work" }),
    `env CLAUDE_CONFIG_DIR=/Users/dev/.claude-work claude --resume ${uuid} --permission-mode plan`);
  assert.equal(sessionAgentResumeIdCommand({ id: "claude", mode: "default", session: uuid }, "/Users/dev/my app's"),
    `cd '/Users/dev/my app'\\''s' && claude --resume ${uuid} --permission-mode manual`);
  assert.equal(sessionAgentResumeIdCommand({ id: "codex", mode: "readOnly", session: uuid }), `codex resume ${uuid} --sandbox read-only --ask-for-approval on-request`);
  for (const cwd of ["relative", "/a/../b", "/a\nb", "/a\\'b", "/x".repeat(3000), 5]) {
    assert.throws(() => sessionAgentResumeIdCommand({ id: "claude", mode: "default", session: uuid }, cwd), /absolute folder/, JSON.stringify(cwd));
  }
  assert.throws(() => sessionAgentResumeIdCommand({ id: "claude", mode: "default" }), /conversation to reopen/);
  assert.throws(() => sessionAgentResumeIdCommand({ id: "claude", mode: "default", session: uuid, prompt: "x" }), /supported agent/);
  // The by-id form never reaches the native restore allowlist.
  assert.equal(readFileSync(NATIVE_CATALOG_PATH, "utf8"), nativeAgentCatalog(), "run node scripts/agent-catalog.mjs");
  assert.ok(!sessionAgentResumeAllowlist().some(entry => /--resume [0-9a-f]{8}-|--session /.test(entry.command)));
});

test("a system prompt goes to the agents that take one, whole and never as a flag", () => {
  const system = "Fix the code, never the test.";
  const lines = Object.fromEntries(SESSION_AGENTS.filter(agentTakesSystem).map(agent => [agent.id, sessionAgentCommand({ id: agent.id, mode: agent.defaultMode, system, prompt: "go" })]));
  assert.deepEqual(Object.keys(lines).sort(), ["claude", "codebuddy", "codex", "droid", "grok", "pi", "qoder", "qwen"]);
  assert.equal(lines.claude, `claude --permission-mode manual --append-system-prompt '${system}' go`);
  assert.equal(lines.codex, `codex --sandbox read-only --ask-for-approval on-request -c 'developer_instructions="${system}"' go`);
  assert.ok(lines.pi.endsWith(` --append-system-prompt '${system}' -- go`));
  assert.ok(lines.grok.includes(` --rules '${system}' go`));
  const uuid = "0123abcd-4567-89ab-cdef-0123456789ab";
  assert.equal(sessionAgentCommand({ id: "claude", mode: "plan", session: uuid, system }), `claude --resume ${uuid} --permission-mode plan --append-system-prompt '${system}'`);
  assert.throws(() => sessionAgentCommand({ id: "opencode", mode: "auto", system }), /does not take a system prompt/);
  for (const bad of ["", "  ", "bell\u0007", "x".repeat(20001), 5]) assert.throws(() => sessionAgentCommand({ id: "claude", mode: "plan", system: bad }), /System prompts/);
});

test("a system prompt of several lines reaches the agent unchanged in the login shells", () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "pzza-system-"));
  try {
    for (const name of ["claude", "codex"]) writeFileSync(path.join(folder, name), "#!/bin/sh\nprintf '%s\\0' \"$@\"\n", { mode: 0o755 });
    const system = "- It's \"yours\": $HOME `id` $(id)\n- C:\\new\\'x!\n\n\tKısa yaz 🍕";
    for (const shell of ["/bin/zsh", "/bin/bash", "/bin/sh", "/opt/homebrew/bin/fish", "/usr/bin/fish"].filter(existsSync)) {
      const run = (choice) => {
        const line = sessionAgentCommand(choice);
        assert.ok(!line.includes("\n"));
        return execFileSync(shell, ["-c", line], { encoding: "utf8", env: { PATH: `${folder}:/usr/bin:/bin`, HOME: folder } }).split("\0").slice(0, -1);
      };
      assert.deepEqual(run({ id: "claude", mode: "plan", system, prompt: "go" }), ["--permission-mode", "plan", "--append-system-prompt", `\n${system}`, "go"], shell);
      const codex = run({ id: "codex", mode: "auto", system });
      assert.deepEqual([codex.at(-2), JSON.parse(codex.at(-1).replace("developer_instructions=", ""))], ["-c", system], shell);
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
