import { useId, useState, type KeyboardEvent } from "react";
import { Search } from "lucide-react";
import { searchSettings, type SettingsEntry } from "./settingsIndex";

/** The search on top of Settings' navigation; what it finds stands in the navigation's place. */
export function SettingsSearch({ query, onQuery, onPick }: { query: string; onQuery: (query: string) => void; onPick: (entry: SettingsEntry) => void }) {
  const [at, setAt] = useState(0);
  const id = useId();
  const found = searchSettings(query);
  const active = Math.min(at, found.length - 1);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); onQuery(""); return; }
    if (event.nativeEvent.isComposing || !found.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setAt((active + (event.key === "ArrowDown" ? 1 : found.length - 1)) % found.length); }
    if (event.key === "Enter") { event.preventDefault(); onPick(found[active]); }
  };
  return <div className="settings-search">
    <label className="settings-search-field">
      <Search size={14} aria-hidden="true" />
      <input type="search" role="combobox" value={query} placeholder="Find a setting" aria-label="Find a setting" aria-expanded={!!query.trim()} aria-controls={id} aria-autocomplete="list"
        aria-activedescendant={found.length ? `${id}-${active}` : undefined} onChange={(event) => { onQuery(event.target.value); setAt(0); }} onKeyDown={onKeyDown} />
    </label>
    {query.trim() ? <div id={id} role="listbox" aria-label="Settings found" className="settings-found">
      {found.map((entry, index) => <div key={`${entry.section}:${entry.page ?? ""}:${entry.label}`} id={`${id}-${index}`} role="option" aria-selected={index === active}
        className={`settings-found-item ${index === active ? "active" : ""}`} onMouseMove={() => setAt(index)} onClick={() => onPick(entry)}>
        <span>{entry.label}</span><small>{entry.where}</small>
      </div>)}
      {found.length ? null : <p role="status">No setting has that name.</p>}
    </div> : null}
  </div>;
}

/** Brings a setting's row into view and marks it for a moment. False while its page has not drawn it yet. */
export function revealSetting(root: HTMLElement, label: string): boolean {
  const name = [...root.querySelectorAll<HTMLElement>(".settings-hub-content :is(.set-label, .settings-row-copy, .dv-row-copy) > span:first-child, .settings-hub-content .set-title")]
    .find((element) => element.offsetParent && element.textContent?.trim() === label);
  if (!name) return false;
  const row = name.closest<HTMLElement>(".set-row, .settings-row, .dv-row, .bar-item-settings") ?? name;
  root.querySelectorAll(".settings-row-found").forEach((element) => element.classList.remove("settings-row-found"));
  row.scrollIntoView({ block: "center" });
  row.classList.add("settings-row-found");
  setTimeout(() => row.classList.remove("settings-row-found"), 1800);
  return true;
}
