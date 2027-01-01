export const PREVIOUS_NAMES_OPTION: string;
export const PREVIOUS_NAMES_SEPARATOR: string;
export const PREVIOUS_NAMES_KEPT: number;
export const RENAMED_OSC: number;
export interface SessionPreviousNames { name: string; previous: string[]; taken?: string[] }
export function followRenamedScript(tmux: string, name: string): string;
export function rememberPreviousNameScript(tmux: string, oldName: string, newName: string): string;
export function parsePreviousNames(output: string): SessionPreviousNames[];
export function followedNames(sessions: readonly SessionPreviousNames[], names: Iterable<string>): [string, string][];
