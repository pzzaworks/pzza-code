// Who a bot can be in the Bots window: a crew off the pizza (drawn in
// src/bots/Mascot.tsx), or its agent's own mark.
export const BOT_MASCOTS = Object.freeze(["slice", "tomato", "mushroom", "basil", "pepper", "cheese", "onion", "anchovy", "pineapple", "chef", "flame"]);

export const isBotMascot = (value) => value === "agent" || BOT_MASCOTS.includes(value);

/** A mascot's color, null for white. */
export const isMascotColor = (value) => value === null || (typeof value === "string" && /^#[0-9a-f]{6}$/.test(value));

/** Raised when the mascots are drawn anew, so a profile photo of the old drawing is replaced. */
const DRAWN = 5;
/** What a bot's profile photo shows. */
export const pictureOf = (bot) => (bot.mascot === "agent" ? `agent:${bot.agent.id}` : `${bot.mascot}:${bot.color ?? "white"}:${DRAWN}`);

/** The one the fewest of these bots have yet, so a new bot looks like nobody else while there is a choice. */
export function freeMascot(bots) {
  const taken = (mascot) => bots.filter(bot => bot.mascot === mascot).length;
  return BOT_MASCOTS.reduce((best, mascot) => (taken(mascot) < taken(best) ? mascot : best));
}
