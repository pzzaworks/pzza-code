import type { AgentPick } from "./taskActions";

// Which agent takes which line of a parallel task. A line nobody touched runs
// the default one, so only the picks are kept, by the line's place.

export type LineAgents = Record<number, AgentPick>;

export const taskLines = (text: string): string[] => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

/** The agent of a line. One that only picked another account of the default agent still follows its mode. */
export function lineAgent(picks: LineAgents, index: number, fallback: AgentPick): AgentPick {
  const pick = picks[index];
  return !pick ? fallback : pick.id === fallback.id ? { ...pick, mode: fallback.mode } : pick;
}

/** `picks` after `next` was chosen for a line: another agent, or another account of the one it has. */
export function pickLineAgent(picks: LineAgents, index: number, fallback: AgentPick, next: AgentPick): LineAgents {
  const { [index]: _before, ...rest } = picks;
  const sameAgent = lineAgent(picks, index, fallback).id === next.id;
  const back = next.id === fallback.id && (!sameAgent || (next.account ?? "") === (fallback.account ?? ""));
  return back ? rest : { ...rest, [index]: next };
}

/** `picks` for the text after an edit: a line keeps its agent when others are added or removed around it. */
export function moveLineAgents(picks: LineAgents, before: readonly string[], after: readonly string[]): LineAgents {
  if (before.length === after.length) return picks;
  const shorter = Math.min(before.length, after.length);
  let head = 0;
  while (head < shorter && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < shorter - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const shift = after.length - before.length;
  return Object.fromEntries(Object.entries(picks).flatMap(([key, pick]) => {
    const index = Number(key);
    const to = index >= before.length - tail ? index + shift : index;
    // A line between the two ends stays where it is, as long as there still is one.
    return index >= before.length - tail || to < after.length - tail ? [[to, pick]] : [];
  }));
}
