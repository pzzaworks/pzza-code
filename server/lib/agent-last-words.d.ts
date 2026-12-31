export function agentLastWords(lines: readonly string[], agent?: string, max?: number): string | null;
export function agentReply(lines: readonly string[], agent?: string, sent?: string): { fixed: boolean; text: string }[];
export function writtenReply(text: string): { fixed: boolean; text: string }[];
export function replyWords(blocks: readonly { fixed: boolean; text: string }[], max?: number): string | null;
export function lastMessageStart(lines: readonly string[]): number;
export function asksUser(words: string): boolean;
export function asksYesNo(words: string): boolean;
export function endsWithHousekeeping(lines: readonly string[]): boolean;
