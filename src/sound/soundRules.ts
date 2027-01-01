import { SESSION_AGENTS } from "../../server/lib/session-agents.js";
import type { NotificationEvent } from "../state/notifications";
import { VOICE_LINES } from "./voiceLines";

// Which sound an event makes, and how many of them are heard: a fleet of
// agents that all finish at once is a few hits, not a drum roll.

/** What Settings turns on and off. */
export const SOUND_KINDS = ["open", "start", "step", "done", "asks", "failed", "note"] as const;
export type SoundKind = (typeof SOUND_KINDS)[number];
/** What an agent does between start and done (server/lib/session-steps.js), the least telling first. */
export const STEP_KINDS = ["look", "run", "edit", "pack", "helper", "slip"] as const;
export type StepKind = (typeof STEP_KINDS)[number];
export type SoundName = Exclude<SoundKind, "step"> | StepKind;
type NewsKind = Exclude<SoundKind, "open" | "step">;

const isStep = (name: SoundName): name is StepKind => STEP_KINDS.some((kind) => kind === name);
export const soundKind = (name: SoundName): SoundKind => (isStep(name) ? "step" : name);

/** Who says it. */
export const VOICES = ["woman", "man"] as const;
export type Voice = (typeof VOICES)[number];
export type SpokenKind = keyof typeof VOICE_LINES.en;
export const isSpoken = (kind: SoundKind): kind is SpokenKind => kind in VOICE_LINES.en;

/** After a line, this long only sounds are heard: several agents that finish together are told once. */
const SPOKEN_GAP_MS = 5000;
/** Whether a kind is said aloud now. Nobody talks over a line; a question does not wait for the gap. */
export const speaksNow = (kind: SoundKind, talking: boolean, sinceLast: number): boolean => isSpoken(kind) && !talking && (kind === "asks" || sinceLast >= SPOKEN_GAP_MS);
/** The next line of a kind, which has as many in every language: any but the last one. `chance` is from 0 to 1. */
export function nextLine(kind: SpokenKind, last: number | undefined, chance: number): number {
  const others = VOICE_LINES.en[kind].map((_, line) => line).filter((line) => line !== last);
  return others[Math.min(others.length - 1, Math.floor(chance * others.length))] ?? 0;
}

const EVENT_SOUNDS: Partial<Record<NotificationEvent, NewsKind>> = {
  "agent-permission": "asks", "bot-waiting": "asks",
  "agent-finished": "done", "bot-finished": "done",
  "agent-start-failed": "failed", "task-start-failed": "failed", "bot-failed": "failed", "model-error": "failed", "setup-failed": "failed", "sync-error": "failed",
};

/** The sound of a notice. A bell from a coding agent means its turn is over; from anything else it is news. */
export function noticeSound(event: NotificationEvent | undefined, fromAgent: boolean): NewsKind {
  if (event === "terminal-bell") return fromAgent ? "done" : "note";
  return (event && EVENT_SOUNDS[event]) ?? "note";
}

/** Semitones each agent's sounds are moved by, so an ear learns who it was. */
const PITCHES = [0, -3, 2, -5, 4, -1, 3, -4];
export function agentPitch(agent: string | undefined): number {
  const at = SESSION_AGENTS.findIndex(({ id }) => id === agent);
  return at < 0 ? 0 : PITCHES[at % PITCHES.length];
}

export interface WorkState { working: boolean; since: number }
/** A turn shorter than this is an agent redrawing its screen. */
const MIN_TURN_MS = 2000;
const MIN_REST_MS = 1500;
/** What a change between working and idle sounds like; the first state known of a session is no change. */
export function workSound(before: WorkState | null, working: boolean, now: number): "start" | "done" | null {
  if (!before || before.working === working) return null;
  const lasted = now - before.since;
  return working ? (lasted >= MIN_REST_MS ? "start" : null) : lasted >= MIN_TURN_MS ? "done" : null;
}

/** Of the steps read at once, the one worth hearing. */
export function loudestStep(steps: readonly string[]): StepKind | undefined {
  return STEP_KINDS.filter((kind) => steps.includes(kind)).at(-1);
}

const RANK: Record<NewsKind, number> = { start: 0, note: 1, done: 2, failed: 3, asks: 4 };
/** Signals of one moment (a bell, a quiet screen, a prompt) come apart by this much; the most pressing one is heard. */
const SETTLE_MS = 300;
/** The same news told again by a slower reading. */
const REPEAT_MS = 6000;
const BURST_MS = 1000;
const BURST_MAX = 3;
/** Steps are a background: this far apart in one session, and between all of them. */
const STEP_GAP_MS = 2500;
const STEP_GAP_ALL_MS = 900;

export interface SoundRequest { name: SoundName; agent?: string }

/** Decides which requests are heard. `about` is the session or bot one is about. */
export function createSoundGate({ play, now = Date.now, after = (ms, run) => { setTimeout(run, ms); } }: {
  play: (request: SoundRequest) => void; now?: () => number; after?: (ms: number, run: () => void) => void;
}): { news: (name: NewsKind, about?: string, agent?: string) => void; step: (name: StepKind, about: string, agent?: string) => void } {
  const settling = new Map<string, { name: NewsKind; agent?: string }>();
  const heard = new Map<string, { name: NewsKind; at: number }>();
  const stepped = new Map<string, number>();
  let lastSound = -Infinity;
  let burst: number[] = [];
  const fire = (about: string) => {
    const request = settling.get(about);
    settling.delete(about);
    if (!request) return;
    const at = now();
    for (const [key, last] of heard) if (at - last.at >= REPEAT_MS) heard.delete(key);
    const last = heard.get(about);
    // A turn that starts is always new; anything else may be the last news once more.
    if (last && request.name !== "start" && RANK[request.name] <= RANK[last.name]) return;
    heard.set(about, { name: request.name, at });
    burst = burst.filter((time) => at - time < BURST_MS);
    if (burst.length >= BURST_MAX && request.name !== "asks") return;
    burst.push(at);
    lastSound = at;
    play(request);
  };
  return {
    news(name, about = `app:${name}`, agent) {
      const waiting = settling.get(about);
      if (waiting && RANK[waiting.name] >= RANK[name]) return;
      settling.set(about, { name, agent });
      if (!waiting) after(SETTLE_MS, () => fire(about));
    },
    step(name, about, agent) {
      const at = now();
      for (const [key, time] of stepped) if (at - time >= STEP_GAP_MS) stepped.delete(key);
      if (stepped.has(about) || at - lastSound < STEP_GAP_ALL_MS) return;
      stepped.set(about, at);
      lastSound = at;
      play({ name, agent });
    },
  };
}
