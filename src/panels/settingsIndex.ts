import { IS_MAC } from "../shortcuts";
import { HAS_TAURI } from "../tauriEnv";
import { generalSections, securitySections, type DeviceLinkSection, type GeneralSection, type SecuritySection } from "./settingsSections";

// What the search in Settings finds: each setting by the name its row has
// there, and the words people look for it with. The page's own rows stay the
// one place that says what a setting does.

export type SettingsTarget =
  | { section: "general"; page: GeneralSection }
  | { section: "security"; page: SecuritySection }
  | { section: "notifications"; page: "activity" | "preferences" }
  | { section: "sounds" | "quick-chat" | "mcp" | "about" | DeviceLinkSection; page?: undefined };
/** `row` is off for an entry that stands for a whole page. */
export type SettingsEntry = SettingsTarget & { label: string; where: string; words: string; row: boolean };

const rows = (target: SettingsTarget, where: string, items: readonly (readonly [label: string, words: string])[]): SettingsEntry[] =>
  items.map(([label, words]) => ({ ...target, label, where, words, row: true }));
const general = (page: GeneralSection, where: string, items: Parameters<typeof rows>[2]): SettingsEntry[] =>
  generalSections.some((item) => item.id === page) ? rows({ section: "general", page }, where, items) : [];

const PAGE_WORDS: Partial<Record<GeneralSection | SecuritySection, string>> = {
  appearance: "look colors design", workspaces: "tabs columns snapshots", bars: "toolbar top bar hide icons tools", terminal: "shell console",
  prompts: "snippets templates", dictation: "voice microphone speech", power: "sleep awake battery", tools: "git node tmux requirements install", permissions: "macos access files", editor: "open files with",
};

export const SETTINGS_INDEX: readonly SettingsEntry[] = [
  ...general("appearance", "Appearance", [
    ["Theme", "color dark light scheme"], ["Grayscale mode", "gray monochrome colors"], ["Animated background", "motion ascii wallpaper"],
    ["Spacing", "gap margin tiles padding"], ["Semi-transparent mode", "transparency glass blur opacity translucent"],
  ]),
  ...general("terminal", "Terminal", [
    ["Font size", "text bigger smaller zoom"], ["Cursor blink", "caret"], ["Copy on select", "clipboard selection"],
    ...(IS_MAC ? [["Option as Meta", "alt key esc"] as const] : []),
    ["Scrollbar", "scroll history"], ["Dim idle sessions", "sleep shade inactive"], ["Programs may set clipboard", "osc 52 copy"], ["Auto-trust folders", "trust agent ask permission"],
  ]),
  ...general("bars", "Menu buttons", [["Session top bar", "tile header buttons hide"], ["Session status bar", "tile footer branch path hide"]]),
  ...general("power", "Power", [["Keep agents running", "sleep awake caffeinate"], ["Also on battery", "sleep unplugged"], ["With the lid closed", "sleep clamshell"]]),
  ...general("dictation", "Dictation", [["Enable dictation", "voice speech microphone"], ["Push to talk", "voice key hold"], ["Stop after silence", "voice pause"]]),
  ...generalSections.map((item): SettingsEntry => ({ section: "general", page: item.id, label: item.label, where: "General", words: PAGE_WORDS[item.id] ?? "", row: false })),
  ...rows({ section: "notifications", page: "preferences" }, "Notifications", [["Enable notifications", "alerts history"], ["System alerts", "desktop banner"], ["Pause alerts", "mute silence do not disturb"], ["Include in activity", "categories events"]]),
  ...rows({ section: "sounds" }, "Sounds", [["Play sounds", "audio effects volume mute silence agents working notifications"], ["Voice", "spoken speech talk woman man listen language announce"], ["PzzaCode opens", "sound launch startup"], ["While it works", "sound steps hooks edits commands"]]),
  { section: "quick-chat", label: "Quick Chat", where: "Settings", words: "agent account device conversation", row: false },
  { section: "devices", label: "All devices", where: "Devices", words: "ssh server remote machine add host", row: false },
  { section: "sync", label: "Project sync", where: "Devices", words: "repositories git clone pull", row: false },
  { section: "ports", label: "Port forwarding", where: "Devices", words: "localhost tunnel", row: false },
  { section: "remote", label: "Remote desktop", where: "Devices", words: "rdp screen linux", row: false },
  ...rows({ section: "live-stats" }, "Live stats", [["Live stats", "cpu memory ram meters"], ["Refresh every", "interval seconds stats"], ["Docker", "containers"]]),
  ...rows({ section: "mcp" }, "Connections", [["Allow app window control", "mcp tools agents"], ["Automatic startup repairs", "mcp servers fix"], ["Integrations", "mcp install agents"]]),
  ...securitySections.map((item): SettingsEntry => ({ section: "security", page: item.id, label: item.label, where: "Security", words: PAGE_WORDS[item.id] ?? "", row: false })),
  ...(HAS_TAURI ? rows({ section: "about" }, "About", [["Software updates", "version upgrade check"], ["Automatic updates", "version upgrade install"], ["What's new", "changelog release notes history"]]) : []),
];

const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The settings every typed word fits, those named by it first. */
export function searchSettings(query: string, index: readonly SettingsEntry[] = SETTINGS_INDEX): SettingsEntry[] {
  const typed = words(query);
  if (!typed.length) return [];
  const score = (entry: SettingsEntry): number => {
    const name = words(entry.label);
    const other = words(`${entry.where} ${entry.words}`);
    let total = 0;
    for (const word of typed) {
      const at = name.findIndex((part) => part.startsWith(word));
      if (at >= 0) total += at === 0 ? 4 : 3;
      else if (other.some((part) => part.startsWith(word))) total += 1;
      else return 0;
    }
    return total;
  };
  return index.map((entry, at) => ({ entry, at, score: score(entry) })).filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.at - b.at).slice(0, 8).map((item) => item.entry);
}
