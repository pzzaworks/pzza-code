import { create } from "zustand";
import { isSupportedLanguage, type SupportedLanguage } from "../supportedLanguages";
import { agentPitch, createSoundGate, isSpoken, nextLine, SOUND_KINDS, soundKind, speaksNow, STEP_KINDS, VOICES, type SoundKind, type SoundName, type SoundRequest, type SpokenKind, type Voice } from "./soundRules";

// The app's sounds: what people chose about them, and the one place that plays them.

export interface SoundPrefs {
  on: boolean;
  /** 0 to 100. */
  volume: number;
  /** The kinds turned off one by one. */
  off: readonly SoundKind[];
  /** Who says what happened, or nobody until someone wants to hear it. */
  voice: Voice | "off";
  /** The language it is said in. */
  language: SupportedLanguage;
}
const STORE_KEY = "pzza.sounds.v1";
export const SOUND_VOLUME = 80;

export function savedSoundPrefs(text: string | null): SoundPrefs {
  const defaults: SoundPrefs = { on: true, volume: SOUND_VOLUME, off: [], voice: "off", language: "en" };
  try {
    const saved: unknown = JSON.parse(text ?? "null");
    if (!saved || typeof saved !== "object") return defaults;
    const { on, volume, off, voice, language } = saved as Record<string, unknown>;
    return {
      on: typeof on === "boolean" ? on : defaults.on,
      volume: typeof volume === "number" && volume >= 0 && volume <= 100 ? Math.round(volume) : defaults.volume,
      off: Array.isArray(off) ? SOUND_KINDS.filter((kind) => off.includes(kind)) : defaults.off,
      voice: voice === "off" ? voice : VOICES.find((name) => name === voice) ?? defaults.voice,
      language: isSupportedLanguage(language) ? language : defaults.language,
    };
  } catch { return defaults; }
}
const read = (): SoundPrefs => {
  try { return savedSoundPrefs(localStorage.getItem(STORE_KEY)); } catch { return savedSoundPrefs(null); }
};

export const useSounds = create<SoundPrefs>(read);
/** Whether a kind is heard at all, so nobody looks for what nobody hears. */
export const soundOn = ({ on, volume, off }: SoundPrefs, kind: SoundKind): boolean => on && volume > 0 && !off.includes(kind);

export function configureSounds(patch: Partial<SoundPrefs>): void {
  useSounds.setState(patch);
  const { on, volume, off, voice, language } = useSounds.getState();
  try { localStorage.setItem(STORE_KEY, JSON.stringify({ on, volume, off, voice, language })); } catch { /* Full or blocked storage only loses the choice at the next start. */ }
}

let hushed: () => boolean = () => false;
/** Wires the sounds to this window: when to keep quiet, and the choices made in another window. */
export function installSounds(quiet: () => boolean): void {
  hushed = quiet;
  window.addEventListener("storage", (event) => { if (event.key === STORE_KEY) useSounds.setState(read()); });
}

// How long the audio device stays open after a sound: an open one keeps the Mac awake.
const REST_MS = 1500;
/** A device that does not open by then would play the sound after its moment. */
const OPEN_MS = 500;
let device: { context: AudioContext; out: AudioNode } | undefined;
let resting: ReturnType<typeof setTimeout> | undefined;
let playing = 0;
/** Keeps what was made or read, and forgets what failed so that the next time can succeed. */
function kept(): (key: string, make: () => Promise<AudioBuffer>) => Promise<AudioBuffer> {
  const all = new Map<string, Promise<AudioBuffer>>();
  return (key, make) => {
    let made = all.get(key);
    if (!made) {
      all.set(key, made = make());
      made.catch(() => all.delete(key));
    }
    return made;
  };
}
const rendered = kept(), recorded = kept();

const lastLine = new Map<SpokenKind, number>();
let talking = false;
let spokeAt = -Infinity;
/** The recording for a kind, or nothing when it is not said: a sound never waits for, or fails with, its words. */
async function words(kind: SoundKind, voice: Voice): Promise<AudioBuffer | null> {
  if (!isSpoken(kind)) return null;
  const { language } = useSounds.getState();
  const line = nextLine(kind, lastLine.get(kind), Math.random());
  try {
    const clip = await recorded(`${voice}:${language}:${kind}:${line}`, () => import("./voiceClips").then(({ voiceClip }) => voiceClip(voice, language, kind, line)));
    lastLine.set(kind, line);
    return clip;
  } catch { return null; }
}

/** The words come once the switches have been heard, over what is left of the sound, in seconds. */
const WORDS_AFTER: Record<SpokenKind, number> = { open: 0.85, done: 0.42, asks: 0.85, failed: 0.5, note: 0.3 };
/** The sound steps back a little for its words. */
const UNDER_WORDS = 0.6;

function openDevice(): { context: AudioContext; out: AudioNode } {
  if (device) return device;
  const context = new AudioContext(), ceiling = context.createDynamicsCompressor();
  // Only what would be too loud for the device is held back, which two sounds at once can be.
  ceiling.threshold.value = -1.5;
  ceiling.knee.value = 0;
  ceiling.ratio.value = 20;
  ceiling.attack.value = 0.002;
  ceiling.release.value = 0.12;
  ceiling.connect(context.destination);
  return (device = { context, out: ceiling });
}

/** Plays one sound to its end, and has `voice` say what it is about. */
async function sound({ name, agent }: SoundRequest, voice: Voice | "off"): Promise<void> {
  if (typeof AudioContext === "undefined") return;
  const pitch = agentPitch(agent), kind = soundKind(name), spoken = voice !== "off";
  if (spoken) talking = true;
  playing++;
  clearTimeout(resting);
  try {
    const [buffer, clip] = await Promise.all([rendered(`${name}:${pitch}`, () => import("./synth").then(({ renderSound }) => renderSound(name, pitch))), spoken ? words(kind, voice) : null]);
    const { context, out } = openDevice();
    if (context.state !== "running") await Promise.race([context.resume(), new Promise((resolve) => setTimeout(resolve, OPEN_MS))]);
    if (context.state !== "running") return;
    const volume = useSounds.getState().volume / 100;
    const begin = (each: AudioBuffer, loud: number, after: number) => new Promise<void>((resolve) => {
      const source = context.createBufferSource(), level = context.createGain();
      source.buffer = each;
      level.gain.value = volume * loud;
      source.connect(level).connect(out);
      source.onended = () => resolve();
      source.start(context.currentTime + after);
    });
    const heard = [begin(buffer, clip ? UNDER_WORDS : 1, 0)];
    if (clip && isSpoken(kind)) heard.push(begin(clip, 1, WORDS_AFTER[kind]).then(() => { spokeAt = Date.now(); }));
    await Promise.all(heard);
  } finally {
    if (spoken) talking = false;
    playing--;
    if (!playing) resting = setTimeout(() => { if (!playing) void device?.context.suspend(); }, REST_MS);
  }
}

const play = (request: SoundRequest): void => {
  const kind = soundKind(request.name);
  if (!soundOn(useSounds.getState(), kind) || hushed()) return;
  void sound(request, speaksNow(kind, talking, Date.now() - spokeAt) ? useSounds.getState().voice : "off").catch(() => { /* No audio device: what it was about is still on screen. */ });
};
const gate = createSoundGate({ play });

/** Something happened to a session or bot (`about`), made by `agent`. */
export const playSound = gate.news;
/** An agent did one thing of many. */
export const playStep = gate.step;
/** The app has opened. */
export const playOpening = (): void => play({ name: "open" });

/** Plays a kind right away, as Settings lets people hear it; the steps follow each other. */
export async function previewSound(kind: SoundKind): Promise<void> {
  const names: readonly SoundName[] = kind === "step" ? STEP_KINDS : [kind];
  for (const name of names) await sound({ name }, talking ? "off" : useSounds.getState().voice);
}
/** Lets people hear a voice before, or right as, they choose it. */
export const previewVoice = (voice: Voice): Promise<void> => sound({ name: "done" }, talking ? "off" : voice);
