import type { Option } from "./Select";

// The time zones a time can be picked in, named by their city.

export const LOCAL_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// The runtime lists some cities under the name they had when they were added.
const RENAMED: Record<string, string> = {
  Asmera: "Asmara", Calcutta: "Kolkata", Coral_Harbour: "Atikokan", Faeroe: "Faroe", Godthab: "Nuuk", Katmandu: "Kathmandu", Kiev: "Kyiv", Rangoon: "Yangon", Saigon: "Ho Chi Minh City",
};
/** "New York" for America/New_York, "Knox, Indiana" for America/Indiana/Knox. */
export function cityOf(zone: string): string {
  const [, ...place] = zone.split("/");
  return place.length ? place.reverse().map((part) => (RENAMED[part] ?? part).replace(/_/g, " ")).join(", ") : zone;
}

// Empty on a system whose web view does not know this kind of name yet.
function named(zone: string, timeZoneName: "shortOffset" | "longGeneric", at: Date): string {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName }).formatToParts(at).find((part) => part.type === "timeZoneName")?.value ?? "";
  } catch { return ""; }
}

function optionOf(zone: string, at: Date): Option {
  const offset = zone === "UTC" ? "GMT" : named(zone, "shortOffset", at);
  // "Pacific Time", "Türkiye Time": how people look for a zone whose city they do not think of.
  const name = zone === "UTC" ? "Coordinated Universal Time" : named(zone, "longGeneric", at);
  return { value: zone, label: cityOf(zone), sub: [offset, name].filter(Boolean).join(", "), group: zone.includes("/") ? zone.split("/")[0] : "Universal" };
}

let listed: { month: number; options: Option[] } | null = null;
/** Every zone by region, this Mac's first. `chosen` is listed even when the runtime does not. */
export function zoneOptions(chosen: string): Option[] {
  const at = new Date();
  // The offsets move with daylight saving, so a list is not kept forever.
  if (listed?.month !== at.getMonth()) {
    const zones = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [LOCAL_ZONE];
    const options = [...new Set(["UTC", ...zones])].map((zone) => optionOf(zone, at));
    options.sort((a, b) => Number(b.value === "UTC") - Number(a.value === "UTC") || (a.group ?? "").localeCompare(b.group ?? "") || a.label.localeCompare(b.label));
    listed = { month: at.getMonth(), options: [{ value: "", label: cityOf(LOCAL_ZONE), sub: "Follows this Mac", group: "This Mac" }, ...options] };
  }
  return listed.options.some((option) => option.value === chosen) ? listed.options : [...listed.options, optionOf(chosen, at)];
}
