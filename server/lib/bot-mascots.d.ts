export type PizzaMascot = "slice" | "tomato" | "mushroom" | "basil" | "pepper" | "cheese" | "onion" | "anchovy" | "pineapple" | "chef" | "flame";
export type BotMascot = PizzaMascot | "agent";
export const BOT_MASCOTS: readonly PizzaMascot[];
export function isBotMascot(value: unknown): value is BotMascot;
export function isMascotColor(value: unknown): value is string | null;
export function pictureOf(bot: { mascot: BotMascot; color: string | null; agent: { id: string } }): string;
export const SOFT_COLORS: readonly string[];
export function freeLook(bots: readonly { mascot: BotMascot; color: string | null }[], random?: () => number): { mascot: PizzaMascot; color: string };
