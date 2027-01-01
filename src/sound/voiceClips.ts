import type { SupportedLanguage } from "../supportedLanguages";
import type { SpokenKind, Voice } from "./soundRules";

// The spoken lines, recorded ahead of time so they start at once and need no
// network. A file is named after what it is about and the place of its line.
const FILES = import.meta.glob<string>("./voices/*/*/*.m4a", { query: "?url", import: "default", eager: true });

export async function voiceClip(voice: Voice, language: SupportedLanguage, kind: SpokenKind, line: number): Promise<AudioBuffer> {
  const url = FILES[`./voices/${voice}/${language}/${kind}-${line + 1}.m4a`];
  if (!url) throw new Error(`No recording of ${kind} ${line + 1} in ${language} by ${voice}.`);
  const file = await fetch(url);
  if (!file.ok) throw new Error(`The recording answered ${file.status}.`);
  return new OfflineAudioContext(1, 1, 48000).decodeAudioData(await file.arrayBuffer());
}
