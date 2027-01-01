import { soundKind, type SoundName } from "./soundRules";

// The app's sounds, made here rather than shipped as files: a small, dull switch
// close to the ear, with a breath of depth that rises under it. They go up when
// something starts and down when it ends. Nothing booms: what is low comes up
// slowly, and what is quick is small and dry. Nothing rings, slides or hisses
// either, which is what makes a bell, an engine or a creature.

// Worked out sample by sample instead of with the browser's audio nodes, which
// switch off at moments of their own and leave a click.

const RATE = 44100;

type Sides = readonly [Float32Array, Float32Array];
/** Where a score is written down: each tone is one piece of `work`, done later. */
interface Desk { dry: Sides; ratio: number; work: (() => void)[] }
/** One tone over another: its pitch as a multiple, how loud it is, and how many seconds it takes to fade to a third. */
type Partial = readonly [ratio: number, level: number, decay: number];

const eased = (part: number): number => part >= 1 ? 1 : part <= 0 ? 0 : 0.5 - 0.5 * Math.cos(Math.PI * part);
/** How much of a sound each ear hears, from -1 for the left to 1 for the right. */
const heardBy = (side: number, loud: number): readonly [number, number] => [Math.cos(((side + 1) * Math.PI) / 4) * loud, Math.sin(((side + 1) * Math.PI) / 4) * loud];

/** Adds one sine to both sides, as loud as `shape` says at each moment. */
function add([left, right]: Sides, at: number, pitch: number, length: number, [toLeft, toRight]: readonly [number, number], shape: (now: number) => number): void {
  const first = Math.round(at * RATE), count = Math.min(Math.round(length * RATE), left.length - first), turn = (2 * Math.PI * pitch) / RATE;
  for (let i = 0; i < count; i++) {
    const value = Math.sin(turn * i) * shape(i / RATE);
    left[first + i] += value * toLeft;
    right[first + i] += value * toRight;
  }
}

/** A small thing that is hit: each of its tones starts in a few thousandths of a second and dies on its own. */
function struck({ dry, ratio, work }: Desk, at: number, pitch: number, length: number, loud: number, side: number, attack: number, partials: readonly Partial[]): void {
  const closing = Math.min(0.06, length * 0.4);
  for (const [times, level, decay] of partials) {
    work.push(() => add(dry, at, pitch * ratio * times, length, heardBy(side, loud * level), (now) => eased(now / attack) * Math.exp(-now / decay) * eased((length - now) / closing)));
  }
}

/** Two things touching: a moment of dull noise, the same every time. */
function touch({ dry, work }: Desk, at: number, seconds: number, loud: number, highest: number, side: number): void {
  work.push(() => {
    const [left, right] = dry, [toLeft, toRight] = heardBy(side, loud);
    const first = Math.round(at * RATE), count = Math.min(Math.round(seconds * 6 * RATE), left.length - first);
    const dull = 1 - Math.exp((-2 * Math.PI * highest) / RATE), low = 1 - Math.exp((-2 * Math.PI * 120) / RATE);
    let seed = 7919 + Math.round(highest), one = 0, two = 0, three = 0, under = 0;
    for (let i = 0; i < count; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      one += (seed / 2147483648 - 1 - one) * dull;
      two += (one - two) * dull;
      three += (two - three) * dull;
      under += (three - under) * low;
      const now = i / RATE, value = (three - under) * eased(now / 0.0015) * Math.exp(-now / seconds) * eased((count - i) / 200);
      left[first + i] += value * toLeft;
      right[first + i] += value * toRight;
    }
  });
}

/** The switch: a tiny latch, and the dull body it sits in. */
function tok(desk: Desk, at: number, pitch: number, { gain = 0.6, side = 0, ring = 0.026 }: { gain?: number; side?: number; ring?: number } = {}): void {
  touch(desk, at, 0.002, gain * 0.49, 1500, side);
  struck(desk, at, pitch * 1.5, 0.09, gain * 0.455, side, 0.002, [[1, 1, 0.018], [1.7, 0.6, 0.012], [2.6, 0.4, 0.007]]);
  struck(desk, at + 0.012, pitch, ring * 6, gain * 1.3, side, 0.004, [[1, 1, ring], [1.52, 0.6, ring * 0.7], [2.31, 0.5, ring * 0.5]]);
}

/** The depth: a soft tone that rises under the rest and never strikes. */
function depth({ dry, ratio, work }: Desk, at: number, pitch: number, length: number, gain: number, attack: number): void {
  const closing = Math.min(length * 0.55, length - attack);
  for (const [times, level] of [[1, 1], [2, 0.35], [3, 0.1]] as const) {
    work.push(() => add(dry, at, pitch * ratio * times, length, heardBy(0, gain * 1.3 * level), (now) => eased(now / attack) * eased((length - now) / closing)));
  }
}

const A2 = 110, E3 = 164.8, GS3 = 207.7, B3 = 246.9;

/** Every sound: how long it lasts with its room, how loud its loudest moment is, and how it is played. */
const SCORES: Record<SoundName, readonly [length: number, loudest: number, play: (desk: Desk) => void]> = {
  // Two switches and a third, and the depth opens under them.
  open: [3.55, 0.787, (desk) => {
    tok(desk, 0, 147, { side: -0.3 });
    tok(desk, 0.2, 196, { gain: 0.5, side: 0.3 });
    tok(desk, 0.52, 165, { ring: 0.045 });
    depth(desk, 0.1, A2, 2.1, 0.32, 0.6);
    depth(desk, 0.55, E3, 1.7, 0.2, 0.6);
    depth(desk, 0.9, GS3, 1.4, 0.1, 0.5);
  }],
  // Up: it begins.
  start: [1.25, 0.410, (desk) => {
    tok(desk, 0, 156, { gain: 0.7 });
    tok(desk, 0.13, 220, { gain: 0.7 });
    depth(desk, 0.1, E3, 0.5, 0.22, 0.15);
  }],
  // Down, and it rests.
  done: [1.65, 0.567, (desk) => {
    tok(desk, 0, 220);
    tok(desk, 0.15, 139, { gain: 0.8, ring: 0.045 });
    depth(desk, 0.12, A2, 0.85, 0.4, 0.15);
  }],
  // Asked twice, the second time left open.
  asks: [1.75, 0.693, (desk) => {
    tok(desk, 0, 208, { gain: 0.7 });
    tok(desk, 0.12, 262, { gain: 0.7 });
    depth(desk, 0.08, B3, 0.32, 0.2, 0.1);
    tok(desk, 0.48, 208, { gain: 0.7 });
    tok(desk, 0.6, 262, { gain: 0.7, ring: 0.04 });
    depth(desk, 0.56, B3, 0.6, 0.24, 0.12);
  }],
  // Two low ones, down, and the depth is dark.
  failed: [1.75, 0.608, (desk) => {
    tok(desk, 0, 147, { gain: 0.8 });
    tok(desk, 0.24, 117, { gain: 0.9, ring: 0.05 });
    depth(desk, 0.16, 92.5, 0.9, 0.42, 0.15);
  }],
  note: [1.15, 0.580, (desk) => {
    tok(desk, 0, 175, { gain: 0.8, ring: 0.04 });
    depth(desk, 0.02, E3, 0.42, 0.2, 0.12);
  }],

  // The steps of an agent at work: the switch alone, quieter and dry.
  look: [0.4, 0.358, (desk) => tok(desk, 0, 247, { gain: 0.45 })],
  run: [0.4, 0.308, (desk) => tok(desk, 0, 147, { gain: 0.63, ring: 0.034 })],
  edit: [0.4, 0.336, (desk) => {
    tok(desk, 0, 196, { gain: 0.45, side: -0.2 });
    tok(desk, 0.09, 196, { gain: 0.45, side: 0.2 });
  }],
  // Much becomes little.
  pack: [0.5, 0.446, (desk) => {
    tok(desk, 0, 247, { gain: 0.5 });
    tok(desk, 0.09, 196, { gain: 0.5 });
    tok(desk, 0.18, 147);
  }],
  // One on each side.
  helper: [0.5, 0.691, (desk) => {
    tok(desk, 0, 165, { side: -0.7 });
    tok(desk, 0.12, 220, { side: 0.7 });
  }],
  slip: [0.5, 0.379, (desk) => {
    tok(desk, 0, 131);
    tok(desk, 0.11, 123);
  }],
};

/** The room: eight echoes that feed each other until they are one, so nothing in it repeats or rings. The lowest tones stay out of it: there they are only mud. */
function room([left, right]: Sides, seconds: number, level: number): void {
  const sizes = [1433, 1801, 2179, 2557, 2917, 3253, 3607, 3989], lines = sizes.map((size) => new Float32Array(size));
  const keep = sizes.map((size) => 10 ** ((-3 * size) / RATE / seconds)), places = new Int32Array(8), soft = new Float64Array(8), back = new Float64Array(8);
  const dark = 1 - Math.exp((-2 * Math.PI * 1100) / RATE), low = 1 - Math.exp((-2 * Math.PI * 85) / RATE), late = Math.round(0.012 * RATE);
  const dryLeft = left.slice(), dryRight = right.slice();
  let underLeft = 0, underRight = 0;
  for (let i = 0; i < left.length; i++) {
    const fromLeft = i >= late ? dryLeft[i - late] : 0, fromRight = i >= late ? dryRight[i - late] : 0;
    underLeft += (fromLeft - underLeft) * low;
    underRight += (fromRight - underRight) * low;
    let sum = 0;
    for (let n = 0; n < 8; n++) {
      soft[n] += (lines[n][places[n]] - soft[n]) * dark;
      back[n] = soft[n] * keep[n];
      sum += back[n];
    }
    for (let n = 0; n < 8; n++) {
      lines[n][places[n]] = back[n] - sum / 4 + (n % 2 ? fromRight - underRight : fromLeft - underLeft);
      places[n] = (places[n] + 1) % sizes[n];
    }
    left[i] += (back[0] - back[2] + back[4] - back[6]) * level;
    right[i] += (back[1] - back[3] + back[5] - back[7]) * level;
  }
}

/** The most that is worked out at once, in ms, so that nothing on screen waits for a sound. */
const TURN_MS = 6;

/** The samples of one sound for the left and the right, `pitch` semitones from where it was written. */
export async function soundSamples(name: SoundName, pitch: number): Promise<Sides> {
  const [length, loudest, play] = SCORES[name];
  const samples = Math.ceil(length * RATE), sides: Sides = [new Float32Array(samples), new Float32Array(samples)], work: Desk["work"] = [];
  play({ dry: sides, ratio: 2 ** (pitch / 12), work });
  // Pressed a little: it gives the low tones overtones that a small speaker can play.
  work.push(() => { for (const side of sides) for (let i = 0; i < samples; i++) side[i] = Math.tanh(side[i] * 1.5) / 1.5; });
  const step = soundKind(name) === "step";
  work.push(() => room(sides, step ? 0.3 : name === "open" ? 0.96 : 0.8, step ? 0.081 : 0.18));
  let began = performance.now();
  for (const piece of work) {
    if (performance.now() - began >= TURN_MS) {
      await new Promise((resolve) => setTimeout(resolve));
      began = performance.now();
    }
    piece();
  }
  let peak = 0;
  for (const side of sides) for (let i = 0; i < samples; i++) peak = Math.max(peak, Math.abs(side[i]));
  // The last of the room fades out rather than being cut.
  for (const side of sides) for (let i = 0; i < samples; i++) side[i] *= (loudest / (peak || 1)) * Math.min(1, (samples - 1 - i) / 1200);
  return sides;
}

export async function renderSound(name: SoundName, pitch: number): Promise<AudioBuffer> {
  const sides = await soundSamples(name, pitch);
  const buffer = new AudioBuffer({ length: sides[0].length, numberOfChannels: 2, sampleRate: RATE });
  sides.forEach((side, index) => buffer.getChannelData(index).set(side));
  return buffer;
}
