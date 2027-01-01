import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import test from "node:test";
import { build } from "esbuild";

const load = async (entry) => {
  const built = await build({ entryPoints: [new URL(`../../src/${entry}`, import.meta.url).pathname], bundle: true, write: false, format: "esm", platform: "node", logLevel: "silent" });
  return import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`);
};
const { agentPitch, createSoundGate, loudestStep, noticeSound, nextLine, SOUND_KINDS, soundKind, speaksNow, STEP_KINDS, VOICES, workSound } = await load("sound/soundRules.ts");
const { savedSoundPrefs, soundOn } = await load("sound/sounds.ts");
const { VOICE_LINES } = await load("sound/voiceLines.ts");
const { SUPPORTED_LANGUAGES } = await load("supportedLanguages.ts");
const { soundSamples } = await load("sound/synth.ts");

function gate() {
  const heard = [], waiting = [];
  let clock = 100_000;
  const made = createSoundGate({ play: ({ name }) => heard.push(name), now: () => clock, after: (ms, run) => waiting.push({ at: clock + ms, run }) });
  const pass = (ms) => {
    clock += ms;
    for (const due of waiting.splice(0)) if (due.at <= clock) due.run(); else waiting.push(due);
  };
  return { ...made, heard, pass };
}

test("sounds are on until someone turns them off, and broken settings fall back", () => {
  assert.deepEqual(savedSoundPrefs(null), { on: true, volume: 80, off: [], voice: "off", language: "en" });
  assert.deepEqual(savedSoundPrefs("{nonsense"), { on: true, volume: 80, off: [], voice: "off", language: "en" });
  assert.deepEqual(savedSoundPrefs(JSON.stringify({ on: false, volume: 900, off: ["step", "piano"] })), { on: false, volume: 80, off: ["step"], voice: "off", language: "en" });
  assert.equal(soundOn({ on: true, volume: 80, off: ["step"] }, "step"), false);
  assert.equal(soundOn({ on: true, volume: 0, off: [] }, "done"), false);
  assert.equal(soundOn({ on: true, volume: 1, off: [] }, "done"), true);
});

test("each event has the sound of what it means", () => {
  assert.equal(noticeSound("agent-permission", true), "asks");
  assert.equal(noticeSound("terminal-bell", true), "done");
  assert.equal(noticeSound("terminal-bell", false), "note");
  assert.equal(noticeSound("bot-failed", true), "failed");
  assert.equal(noticeSound(undefined, false), "note");
  assert.equal(soundKind("edit"), "step");
  assert.equal(soundKind("done"), "done");
  assert.notEqual(agentPitch("claude"), agentPitch("codex"));
  assert.equal(agentPitch(undefined), 0);
});

test("only a real turn starts and ends with a sound", () => {
  assert.equal(workSound(null, true, 5000), null, "an app that opens on a working agent says nothing");
  assert.equal(workSound({ working: false, since: 0 }, true, 5000), "start");
  assert.equal(workSound({ working: true, since: 0 }, false, 5000), "done");
  assert.equal(workSound({ working: true, since: 4000 }, false, 5000), null, "a redrawn screen is no turn");
  assert.equal(loudestStep(["look", "slip", "edit"]), "slip");
  assert.equal(loudestStep(["look", "other"]), "look");
  assert.equal(loudestStep([]), undefined);
});

test("one moment told by several signals is heard once, as its most pressing one", () => {
  const { news, heard, pass } = gate();
  news("done", "a"); news("asks", "a"); news("done", "a");
  pass(300);
  assert.deepEqual(heard, ["asks"]);
  pass(2000); news("done", "a"); pass(300);
  assert.deepEqual(heard, ["asks"], "the slower reading of the same news");
  news("start", "a"); pass(300);
  pass(3000); news("done", "a"); pass(300);
  assert.deepEqual(heard, ["asks", "start", "done"], "a new turn is new");
});

test("a fleet that finishes at once is a few hits, and a question always gets through", () => {
  const { news, heard, pass } = gate();
  for (let at = 0; at < 9; at++) news("done", `s${at}`);
  news("asks", "last");
  pass(300);
  assert.deepEqual(heard, ["done", "done", "done", "asks"]);
});

test("steps keep their distance", () => {
  const { step, news, heard, pass } = gate();
  step("edit", "a"); step("run", "a"); step("run", "b");
  assert.deepEqual(heard, ["edit"]);
  pass(1000); step("run", "b"); step("run", "a");
  assert.deepEqual(heard, ["edit", "run"]);
  news("done", "a"); pass(300); step("look", "c");
  assert.deepEqual(heard, ["edit", "run", "done"], "never on top of the news");
  pass(2600); step("look", "a");
  assert.deepEqual(heard, ["edit", "run", "done", "look"]);
});

test("a sound is short, never clicks and is the same every time", async () => {
  for (const name of [...SOUND_KINDS.filter((kind) => kind !== "step"), ...STEP_KINDS]) {
    for (const pitch of [0, agentPitch("codex")]) {
      const sides = await soundSamples(name, pitch);
      assert.deepEqual(sides, await soundSamples(name, pitch), name);
      for (const side of sides) {
        assert.ok(side.length <= 3.6 * 44100, `${name} is over in three and a half seconds`);
        const bends = new Float64Array(side.length);
        let sharpest = 2, peak = 0;
        for (let i = 0; i < side.length; i++) {
          peak = Math.max(peak, Math.abs(side[i]));
          if (i > 1) bends[i] = Math.abs(side[i] - 2 * side[i - 1] + side[i - 2]);
          if (bends[i] > bends[sharpest]) sharpest = i;
        }
        assert.ok(peak > 0.02 && peak < 0.95, `${name} peaks at ${peak}`);
        // A bright tone bends sharply over and over; a click does it once, far above what is around it.
        const around = Math.max(...bends.subarray(Math.max(0, sharpest - 1300), Math.max(0, sharpest - 60)), ...bends.subarray(sharpest + 60, sharpest + 1300));
        assert.ok(bends[sharpest] < 0.004 || bends[sharpest] < 2.5 * around, `${name} clicks (${bends[sharpest]} next to ${around})`);
        assert.ok(Math.abs(side[0]) < 0.001 && Math.abs(side.at(-1)) < 0.001, `${name} starts and ends in silence`);
      }
    }
  }
});

test("the voice says something else each time, and never talks over itself", () => {
  for (const [kind, lines] of Object.entries(VOICE_LINES.en)) {
    for (const chance of [0, 0.5, 0.999]) for (let last = 0; last < lines.length; last++) {
      const line = nextLine(kind, last, chance);
      assert.ok(lines[line], `${kind} ${line}`);
      if (lines.length > 1) assert.notEqual(line, last, kind);
    }
  }
  assert.equal(speaksNow("done", false, Infinity), true);
  assert.equal(speaksNow("done", false, 3000), false, "others that finish right after are only heard");
  assert.equal(speaksNow("asks", false, 3000), true, "a question is always said");
  assert.equal(speaksNow("asks", true, Infinity), false, "but not over another line");
  for (const kind of ["start", "step"]) assert.equal(speaksNow(kind, false, Infinity), false, kind);
});

test("every line is recorded by every voice in every language dictation knows", async () => {
  const codes = SUPPORTED_LANGUAGES.map(({ code }) => code);
  assert.deepEqual(Object.keys(VOICE_LINES).sort(), [...codes].sort());
  for (const code of codes) {
    for (const [kind, lines] of Object.entries(VOICE_LINES.en)) assert.equal(VOICE_LINES[code][kind].length, lines.length, `${code} ${kind}`);
    for (const voice of VOICES) {
      const files = (await readdir(new URL(`../../src/sound/voices/${voice}/${code}/`, import.meta.url))).filter((name) => name.endsWith(".m4a")).sort();
      assert.deepEqual(files, Object.entries(VOICE_LINES[code]).flatMap(([kind, lines]) => lines.map((_, line) => `${kind}-${line + 1}.m4a`)).sort(), `${voice} ${code}`);
    }
  }
});

test("a saved voice is kept, and an unknown one is the default", () => {
  assert.equal(savedSoundPrefs(JSON.stringify({ voice: "off" })).voice, "off");
  assert.equal(savedSoundPrefs(JSON.stringify({ voice: "man" })).voice, "man");
  assert.equal(savedSoundPrefs(JSON.stringify({ voice: "woman" })).voice, "woman", "a voice chosen before it was off by default stays");
  assert.equal(savedSoundPrefs(JSON.stringify({ voice: "robot" })).voice, "off");
  assert.equal(savedSoundPrefs(JSON.stringify({ language: "hi" })).language, "hi");
  assert.equal(savedSoundPrefs(JSON.stringify({ language: "xx" })).language, "en");
});
