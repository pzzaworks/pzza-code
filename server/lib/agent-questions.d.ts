export interface TrustQuestion {
  question: string[];
  /** The choices as the agent shows them, top to bottom. */
  options: string[];
  /** Index of the highlighted choice. */
  selected: number;
  /** Index of the choice that trusts just this folder. */
  trust: number;
  /** Tells it from another question. */
  mark: string;
}
export function readTrustQuestion(lines: readonly string[]): TrustQuestion | null;
export function readFolderTrust(lines: readonly string[], cwd: string): TrustQuestion | null;
