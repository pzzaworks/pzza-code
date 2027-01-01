import { create } from "zustand";
import { deliverDesktopAlert } from "../desktopNotifications";
import { noticeSound } from "../sound/soundRules";
import { playSound } from "../sound/sounds";
import { TILE_WINDOW_TILE_ID } from "../windowRole";
import { SESSION_AGENTS, sessionAgent, type SessionAgentId } from "../../server/lib/session-agents.js";

export type NotificationCategory = "sync" | "terminal" | "app";
export const NOTIFICATION_EVENTS = {
  "agent-start-failed": "Agent start failed",
  "model-ready": "Voice model downloaded", "model-error": "Voice model download failed",
  "setup-installed": "Requirement installed", "setup-failed": "Requirement install failed",
  "sync-completed": "Sync completed", "sync-error": "Sync errors",
  "terminal-bell": "Terminal attention signal", "terminal-exit": "Terminal process exit",
  "agent-finished": "Agent finished with changes", "agent-permission": "Agent asks for approval or an answer",
  "task-start-failed": "Task start failed",
  "bot-finished": "Bot finished", "bot-waiting": "Bot needs an answer", "bot-failed": "Bot could not finish",
} as const;
export type NotificationEvent = keyof typeof NOTIFICATION_EVENTS;
export const NOTIFICATION_EVENT_CATEGORIES: Record<NotificationEvent, NotificationCategory> = {
  "agent-start-failed": "app", "task-start-failed": "app",
  "bot-finished": "app", "bot-waiting": "app", "bot-failed": "app",
  "model-ready": "app", "model-error": "app", "setup-installed": "app", "setup-failed": "app",
  "sync-completed": "sync", "sync-error": "sync", "terminal-bell": "terminal", "terminal-exit": "terminal", "agent-finished": "terminal", "agent-permission": "terminal",
};
export interface NotificationTarget { tileId?: string; section?: "sync" | "mcp" | "devices" | "general" | "quick-chat"; botId?: string }
/** A follow-up a notice offers besides opening its target: the tile's uncommitted changes. */
/**
 * How an approval prompt stopped waiting: answered from the app or in the
 * terminal, its tile closed, an answer from the app was cut short, or its
 * pane could not be confirmed to run that agent.
 */
export type PermissionOutcome = "answered" | "elsewhere" | "closed" | "interrupted" | "unverified";
const PERMISSION_OUTCOMES: readonly string[] = ["answered", "elsewhere", "closed", "interrupted", "unverified"];
/**
 * A follow-up a notice offers besides opening its target: the tile's
 * uncommitted changes, or the choices of an agent's approval prompt.
 */
export type NoticeAction =
  | { kind: "review-changes"; folder: string }
  | { kind: "permission"; promptId: string; agent: SessionAgentId; outcome?: PermissionOutcome; choice?: string };
function savedAction(value: unknown): NoticeAction | undefined {
  if (!value || typeof value !== "object") return undefined;
  const action = value as Record<string, unknown>;
  if (action.kind === "review-changes" && typeof action.folder === "string" && action.folder.startsWith("/") && action.folder.length <= 4096) return { kind: "review-changes", folder: action.folder };
  const agent = action.kind === "permission" ? sessionAgent(action.agent) : undefined;
  if (agent && typeof action.promptId === "string" && action.promptId.length <= 64) {
    // A prompt cannot outlive the app session that saw it.
    const outcome = typeof action.outcome === "string" && PERMISSION_OUTCOMES.includes(action.outcome) ? action.outcome as PermissionOutcome : "closed";
    return { kind: "permission", promptId: action.promptId, agent: agent.id, outcome, choice: typeof action.choice === "string" ? action.choice.slice(0, 80) : undefined };
  }
  return undefined;
}
/** The device a terminal notice comes from: its name, and its host ("" for this Mac) for the OS logo. */
export interface NoticeDevice { name: string; host: string }
export interface Notice {
  event?: NotificationEvent;
  id: string; category: NotificationCategory; title: string; body: string;
  /** Where the notice comes from: a session's name, or a part of the app. */
  source?: string;
  device?: NoticeDevice;
  /** The coding agent it is about, for its logo and an answer. */
  agent?: SessionAgentId;
  /** What the user wrote back to the agent from this notice. */
  reply?: string;
  createdAt: number; read: boolean; target?: NotificationTarget; dedupeKey?: string;
  action?: NoticeAction;
}
interface Preferences {
  enabled: boolean; desktop: boolean;
  events: Partial<Record<NotificationEvent, boolean>>;
  categories: Record<NotificationCategory, boolean>; mutedUntil: number;
}
interface NotificationState {
  items: Notice[]; preferences: Preferences;
  read(id?: string): void; readTile(tileId: string): void; clear(): void; remove(id: string): void;
  update(id: string, patch: Partial<Pick<Notice, "title" | "body" | "action" | "reply">>): void;
  configure(patch: Partial<Preferences>): void;
}
const storeName = "pzza.notifications.v1";
const defaults: Preferences = { enabled: true, desktop: false, events: {}, categories: { sync: true, terminal: true, app: true }, mutedUntil: 0 };
const categories = ["sync", "terminal", "app"];
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/g;
const REPLY_CHARS = 280;
// The agent a title opens with, as in "Codex finished its turn"; the longest
// name wins where one starts another.
function agentNamedIn(title: unknown): SessionAgentId | undefined {
  if (typeof title !== "string") return undefined;
  return SESSION_AGENTS.filter(({ label }) => title.startsWith(`${label} `) || title.startsWith(`${label}:`))
    .sort((a, b) => b.label.length - a.label.length)[0]?.id;
}
/** The agent and reply of a stored or handed-over notice; one saved without an agent names it in its approval or title. */
function noticeAgent(row: { agent?: unknown; reply?: unknown; title?: unknown }, action: NoticeAction | undefined): Pick<Notice, "agent" | "reply"> {
  return {
    agent: sessionAgent(row.agent)?.id ?? (action?.kind === "permission" ? action.agent : undefined) ?? agentNamedIn(row.title),
    reply: typeof row.reply === "string" && row.reply ? row.reply.slice(0, REPLY_CHARS) : undefined,
  };
}
/** A notice's device, kept only with a usable name; text is capped and stripped of control characters. */
function noticeDevice(value: unknown): NoticeDevice | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { name, host } = value as Record<string, unknown>;
  const clean = (text: unknown) => (typeof text === "string" ? text.replace(CONTROL_CHARS, "").slice(0, 100) : "");
  const device = { name: clean(name), host: clean(host) };
  return device.name ? device : undefined;
}

// Terminal notices saved before the device was kept apart carry it in their
// source as "session (device)". Split it back out so they show the device
// with its logo too: "This device" is this Mac; any other name was the
// device's name or ssh host, which the logo lookup takes as its host.
const LEGACY_ORIGIN = /^(.+) \(([^()]+)\)$/;
function legacyOrigin(category: string, source: string | undefined): Pick<Notice, "source" | "device"> | null {
  const match = category === "terminal" && source ? LEGACY_ORIGIN.exec(source) : null;
  if (!match) return null;
  const [, session, name] = match;
  return { source: session, device: { name, host: /^this (device|mac)$/i.test(name) ? "" : name } };
}

function initial(): { items: Notice[]; preferences: Preferences } {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storeName) || "null");
    if (!saved || typeof saved !== "object") return { items: [], preferences: defaults };
    const raw = saved as Record<string, unknown>;
    const items = Array.isArray(raw.items) ? raw.items.filter((item): item is Notice => {
      if (!item || typeof item !== "object") return false;
      const row = item as Record<string, unknown>;
      return typeof row.id === "string" && typeof row.category === "string" && categories.includes(row.category) &&
        typeof row.title === "string" && row.title.length <= 160 && typeof row.body === "string" && row.body.length <= 4000 &&
        typeof row.createdAt === "number" && Number.isFinite(row.createdAt) && row.createdAt <= Date.now() && row.createdAt > Date.now() - 30 * 86400000 && typeof row.read === "boolean";
    }).slice(0, 300).map(item => {
      const target: NotificationTarget = {};
      if (item.target && typeof item.target === "object") {
        if (typeof item.target.tileId === "string" && item.target.tileId.length <= 512) target.tileId = item.target.tileId;
        if (item.target.section === "sync" || item.target.section === "mcp" || item.target.section === "devices" || item.target.section === "general" || item.target.section === "quick-chat") target.section = item.target.section;
        if (typeof item.target.botId === "string" && item.target.botId.length <= 64) target.botId = item.target.botId;
      }
      const event = item.event && Object.hasOwn(NOTIFICATION_EVENTS, item.event) ? item.event : undefined;
      const action = savedAction(item.action);
      // A prompt still waiting at the last run is rescanned and announced afresh.
      const read = item.read || (action?.kind === "permission" && !(item.action as { outcome?: unknown }).outcome);
      const source = typeof item.source === "string" && item.source ? item.source.slice(0, 160) : undefined;
      const device = noticeDevice(item.device);
      const origin = device ? { source, device } : legacyOrigin(item.category, source) ?? { source, device };
      return { ...item, ...noticeAgent(item, action), read, event, target, action, dedupeKey: typeof item.dedupeKey === "string" ? item.dedupeKey.slice(0, 512) : undefined, source: origin.source, device: noticeDevice(origin.device) };
    }) : [];
    const preferences = { ...defaults, categories: { ...defaults.categories } };
    if (raw.preferences && typeof raw.preferences === "object") {
      const value = raw.preferences as Record<string, unknown>;
      for (const field of ["enabled", "desktop"] as const) if (typeof value[field] === "boolean") preferences[field] = value[field];
      if (typeof value.mutedUntil === "number" && Number.isFinite(value.mutedUntil)) preferences.mutedUntil = value.mutedUntil;
      if (value.events && typeof value.events === "object") {
        preferences.events = {};
        for (const event of Object.keys(NOTIFICATION_EVENTS) as NotificationEvent[]) {
          const flag = (value.events as Record<string, unknown>)[event];
          if (typeof flag === "boolean") preferences.events[event] = flag;
        }
      }
      if (value.categories && typeof value.categories === "object") {
        const flags = value.categories as Record<string, unknown>;
        for (const category of ["sync", "terminal", "app"] as const) if (typeof flags[category] === "boolean") preferences.categories[category] = flags[category];
      }
    }
    return { items, preferences };
  } catch { return { items: [], preferences: defaults }; }
}
// Tiles that own an unread notice, sorted. Subscribe through useShallow so a
// new notice for an already waiting tile changes nothing.
export function unreadTileIds(state: Pick<NotificationState, "items">): string[] {
  const ids = new Set<string>();
  for (const item of state.items) {
    if (!item.read && item.target?.tileId) ids.add(item.target.tileId);
  }
  return [...ids].sort();
}

export const useNotifications = create<NotificationState>((set) => ({
  ...initial(),
  read: (id) => set(state => ({ items: state.items.map(item => !id || item.id === id ? { ...item, read: true } : item) })),
  readTile: (tileId) => set(state => {
    if (!state.items.some(item => !item.read && item.target?.tileId === tileId)) return state;
    return { items: state.items.map(item => item.target?.tileId === tileId ? { ...item, read: true } : item) };
  }),
  clear: () => set({ items: [] }),
  remove: (id) => set(state => ({ items: state.items.filter(item => item.id !== id) })),
  update: (id, patch) => set(state => ({ items: state.items.map(item => item.id !== id ? item : {
    ...item, ...patch, title: (patch.title ?? item.title).slice(0, 160), body: (patch.body ?? item.body).slice(0, 4000), reply: (patch.reply ?? item.reply)?.slice(0, REPLY_CHARS),
  }) })),
  configure: (patch) => set(state => ({ preferences: { ...state.preferences, ...patch } })),
}));
// Saving serializes the whole history (up to 300 notices with full bodies),
// so changes are written at most twice a second, and only when the history
// or preferences actually changed. Leaving or hiding the page writes any
// pending change at once, so nothing is lost on quit.
const PERSIST_DELAY_MS = 500;
let persisted: Pick<NotificationState, "items" | "preferences"> | null = null;
let persistTimer: ReturnType<typeof setTimeout> | undefined;
/** Writes any pending history change now. */
export function persistNotifications(): void {
  // The history belongs to the main window; a detached session window hands
  // what changes in it over instead (see mirrorNoticesTo).
  if (TILE_WINDOW_TILE_ID !== null) return;
  clearTimeout(persistTimer);
  persistTimer = undefined;
  const { items, preferences } = useNotifications.getState();
  if (persisted && persisted.items === items && persisted.preferences === preferences) return;
  persisted = { items, preferences };
  try { localStorage.setItem(storeName, JSON.stringify({ items, preferences })); } catch { /* Keep the in-memory history when storage is full or unavailable. */ }
}
useNotifications.subscribe(() => {
  if (persistTimer === undefined) persistTimer = setTimeout(persistNotifications, PERSIST_DELAY_MS);
});
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") persistNotifications(); });
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("pagehide", persistNotifications);
persistNotifications();
// History keeps the full body; cards and desktop alerts show a bounded preview
// so a long terminal response does not take over the panel.
export const NOTICE_PREVIEW_CHARS = 280;
export function noticePreview(text: string, max = NOTICE_PREVIEW_CHARS): string {
  const chars = Array.from(text.trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : chars.join("");
}
/** Points the notices of renamed tiles at their new ids (old id → new id), so they still open the tile. */
export function retargetNotifications(moved: Readonly<Record<string, string>>): void {
  const { items } = useNotifications.getState();
  if (!items.some((item) => item.target?.tileId && Object.hasOwn(moved, item.target.tileId))) return;
  useNotifications.setState({
    items: items.map((item) => (item.target?.tileId && Object.hasOwn(moved, item.target.tileId) ? { ...item, target: { ...item.target, tileId: moved[item.target.tileId] } } : item)),
  });
}
/** Whether the master, category and event switches let this kind of notice into the history. */
export function noticeAllowed(category: NotificationCategory, event?: NotificationEvent): boolean {
  const { preferences } = useNotifications.getState();
  return preferences.enabled && preferences.categories[category] && (!event || preferences.events[event] !== false);
}
export type NoticeInput = Omit<Notice, "id" | "createdAt" | "read">;

/** One change to the history, as a detached session window hands it to the main window. */
export type NoticeChange = { kind: "upsert"; notice: Notice } | { kind: "remove"; id: string };

/**
 * In a detached session window: the notices its terminal raises, resolves and
 * reads live in its own (unsaved) history like anywhere else, and every change
 * to it is handed to `send` for the main window, which keeps the real one.
 * Desktop alerts are decided here, by this window's focus.
 */
export function mirrorNoticesTo(send: (changes: NoticeChange[]) => void): () => void {
  return useNotifications.subscribe((state, previous) => {
    if (state.items === previous.items) return;
    const before = new Map(previous.items.map((item) => [item.id, item]));
    const changes: NoticeChange[] = [];
    for (const item of state.items) if (before.get(item.id) !== item) changes.push({ kind: "upsert", notice: item });
    const after = new Set(state.items.map((item) => item.id));
    for (const id of before.keys()) if (!after.has(id)) changes.push({ kind: "remove", id });
    if (changes.length) send(changes);
  });
}

/** A notice another window handed over, checked as strictly as a saved one; null when it is not one. */
function mirroredNotice(value: unknown): Notice | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || !row.id || row.id.length > 64) return null;
  if (typeof row.createdAt !== "number" || !Number.isFinite(row.createdAt) || row.createdAt > Date.now() + 60000) return null;
  if (typeof row.read !== "boolean") return null;
  if (typeof row.category !== "string" || !categories.includes(row.category) || typeof row.title !== "string" || typeof row.body !== "string") return null;
  const target: NotificationTarget = {};
  if (row.target && typeof row.target === "object") {
    const raw = row.target as Record<string, unknown>;
    if (typeof raw.tileId === "string" && raw.tileId.length <= 512) target.tileId = raw.tileId;
    if (raw.section === "sync" || raw.section === "mcp" || raw.section === "devices" || raw.section === "general" || raw.section === "quick-chat") target.section = raw.section;
    if (typeof raw.botId === "string" && raw.botId.length <= 64) target.botId = raw.botId;
  }
  const action = liveAction(row.action);
  return {
    id: row.id,
    ...noticeAgent(row, action),
    createdAt: row.createdAt,
    read: row.read,
    category: row.category as NotificationCategory,
    title: row.title.slice(0, 160),
    body: row.body.slice(0, 4000),
    event: typeof row.event === "string" && Object.hasOwn(NOTIFICATION_EVENTS, row.event) ? row.event as NotificationEvent : undefined,
    source: typeof row.source === "string" && row.source ? row.source.slice(0, 160) : undefined,
    device: noticeDevice(row.device),
    target: target.tileId || target.section || target.botId ? target : undefined,
    dedupeKey: typeof row.dedupeKey === "string" ? row.dedupeKey.slice(0, 512) : undefined,
    action,
  };
}

// A live notice's action as it is now: unlike a saved one (savedAction), a
// permission prompt without an outcome is still waiting, not closed.
function liveAction(value: unknown): NoticeAction | undefined {
  const action = savedAction(value);
  if (action?.kind !== "permission") return action;
  const outcome = (value as { outcome?: unknown }).outcome;
  return { ...action, outcome: typeof outcome === "string" && PERMISSION_OUTCOMES.includes(outcome) ? outcome as PermissionOutcome : undefined };
}

/**
 * In the main window: applies what a detached session window changed in its
 * history. A notice it raised joins this history as it is (it already passed
 * that window's preferences and alerted there), and a read notice never turns
 * unread again.
 */
export function applyMirroredNotices(value: unknown): void {
  if (!Array.isArray(value)) return;
  let items = useNotifications.getState().items;
  for (const change of value.slice(0, 300)) {
    if (!change || typeof change !== "object") continue;
    const { kind, id, notice } = change as Record<string, unknown>;
    if (kind === "remove" && typeof id === "string") {
      items = items.filter((item) => item.id !== id);
      continue;
    }
    const incoming = kind === "upsert" ? mirroredNotice(notice) : null;
    if (!incoming) continue;
    const existing = items.find((item) => item.id === incoming.id);
    items = existing
      ? items.map((item) => item.id !== incoming.id ? item : { ...item, title: incoming.title, body: incoming.body, action: incoming.action, reply: incoming.reply ?? item.reply, read: item.read || incoming.read })
      : [...items, incoming].sort((a, b) => b.createdAt - a.createdAt);
  }
  const now = Date.now();
  if (items !== useNotifications.getState().items) useNotifications.setState({ items: items.filter((item) => now - item.createdAt < 30 * 86400000).slice(0, 300) });
}

/**
 * Records a notice; returns its id, or undefined when preferences or dedupe dropped it. `listed` keeps it to the history: no
 * desktop alert and no sound. `sound` is for a caller that knows better than the event what it sounds like; null is silent.
 */
export function notify(input: NoticeInput, { listed = false, sound = noticeSound(input.event, !!input.agent) }: { listed?: boolean; sound?: ReturnType<typeof noticeSound> | null } = {}): string | undefined {
  const { items, preferences } = useNotifications.getState();
  if (!noticeAllowed(input.category, input.event)) return undefined;
  const now = Date.now();
  if (input.dedupeKey && items.some(item => item.dedupeKey === input.dedupeKey && now - item.createdAt < 30000)) return undefined;
  const notice: Notice = { ...input, title: input.title.slice(0, 160), body: input.body.slice(0, 4000), source: input.source?.slice(0, 160) || undefined, device: noticeDevice(input.device), id: crypto.randomUUID(), createdAt: now, read: false };
  useNotifications.setState({ items: [notice, ...items.filter(item => now - item.createdAt < 30 * 86400000)].slice(0, 300) });
  if (listed || preferences.mutedUntil > now) return notice.id;
  if (sound) playSound(sound, notice.target?.tileId ?? notice.target?.botId, notice.agent);
  const canDeliver = () => {
    const current = useNotifications.getState().preferences;
    return current.enabled && current.desktop && current.categories[input.category] && (!input.event || current.events[input.event] !== false) && current.mutedUntil <= Date.now() && !document.hasFocus();
  };
  const origin = notice.source && notice.device ? `${notice.source} (${notice.device.name})` : notice.source;
  if (canDeliver()) void deliverDesktopAlert({ ...notice, title: origin ? `${origin} - ${notice.title}` : notice.title, body: noticePreview(notice.body) }, canDeliver).catch(() => { /* Activity history remains available when the OS rejects an alert. */ });
  return notice.id;
}
