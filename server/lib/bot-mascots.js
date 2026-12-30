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

/** The soft colors a mascot can have besides white; workspaces have the same (src/workspaces.ts). */
export const SOFT_COLORS = Object.freeze([
  "#7aa2f7", "#9ece6a", "#e0af68", "#f7768e", "#bb9af7", "#2ac3de", "#ff9e64", "#73daca",
  "#b7c9f2", "#45b98a", "#f0da72", "#ffc0ae", "#f08fd0", "#f7c4ec", "#b5b257", "#a79ba6",
]);

/** A mascot and a color by chance, of those the fewest of these bots have: a new bot looks like nobody else while there is a choice. */
export function freeLook(bots, random = Math.random) {
  const pick = (choices, key) => {
    const taken = choices.map(choice => bots.filter(bot => bot[key] === choice).length);
    const free = choices.filter((_, at) => taken[at] === Math.min(...taken));
    return free[Math.floor(random() * free.length)];
  };
  return { mascot: pick(BOT_MASCOTS, "mascot"), color: pick(SOFT_COLORS, "color") };
}
