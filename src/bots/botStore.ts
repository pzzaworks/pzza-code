import { create } from "zustand";
import type { BotSchedule } from "../../server/lib/bot-schedule.js";
import { fetchBots, type Bot, type BotAgent, type BotFields, type BotJob, type BotRun } from "./botApi";

// What the device agent last said about the bots, and what the Bots window
// shows. The agent owns the data: every action goes there first and the list
// is read again right after it.

interface BotsState { loaded: boolean; error: string | null; rev: string | null; system: string; bots: Bot[]; jobs: BotJob[]; runs: BotRun[] }
export const useBots = create<BotsState>(() => ({ loaded: false, error: null, rev: null, system: "", bots: [], jobs: [], runs: [] }));

let reading: Promise<void> | null = null;
export function refreshBots(): Promise<void> {
  reading ??= fetchBots(useBots.getState().rev)
    .then((next) => { if (next || !useBots.getState().loaded || useBots.getState().error) useBots.setState({ ...(next ?? {}), loaded: true, error: null }); })
    .catch((cause: unknown) => { useBots.setState({ error: cause instanceof Error ? cause.message : "Bots are unavailable right now." }); })
    .finally(() => { reading = null; });
  return reading;
}
/** Reads the list as it is after an action: a read already on its way may be older than it. */
export async function reloadBots(): Promise<void> {
  await reading;
  await refreshBots();
}

/** A bot and first job to start from; the user confirms both. */
export interface BotDraft extends Partial<Pick<BotFields, "name" | "mascot" | "color" | "brief" | "memory">> { agent?: BotAgent["id"]; prompt?: string; when?: BotSchedule }
export type BotsView =
  | { kind: "today" }
  /** The crew itself: on a narrow window the list, on a wide one the day beside it. */
  | { kind: "crew" }
  /** The crew on the user's phone (TelegramPage); `own` is a bot to connect by a token. */
  | { kind: "telegram"; own?: string }
  | { kind: "new"; draft?: BotDraft }
  | { kind: "bot"; id: string; draft?: BotDraft }
  | { kind: "edit"; id: string };

interface BotsUiState {
  open: boolean;
  view: BotsView;
  /** What went wrong with the last action, until dismissed or replaced. */
  problem: string | null;
  show(view?: BotsView): void;
  close(): void;
  go(view: BotsView): void;
  /** Runs an action, then reads the bots again; a failure shows in the window. True when it worked. */
  act(action: () => Promise<unknown>): Promise<boolean>;
}
export const useBotsUi = create<BotsUiState>((set) => ({
  open: false,
  view: { kind: "today" },
  problem: null,
  show: (view) => { set({ open: true, problem: null, ...(view ? { view } : {}) }); void refreshBots(); },
  close: () => set({ open: false, problem: null }),
  go: (view) => set({ view, problem: null }),
  act: async (action) => {
    set({ problem: null });
    try {
      await action();
      await reloadBots();
      return true;
    } catch (cause) {
      set({ problem: cause instanceof Error ? cause.message : "That did not work." });
      return false;
    }
  },
}));

// ---------------------------------------------------------------- reading

export const isActive = (run: BotRun) => run.state === "starting" || run.state === "working" || run.state === "waiting";
export const activeRun = (runs: readonly BotRun[], botId: string) => runs.find((run) => run.botId === botId && isActive(run));
/** The next scheduled job of a bot, if any. */
export const nextJob = (jobs: readonly BotJob[], botId: string) => jobs.filter((job) => job.botId === botId && job.nextAt !== null)
  .reduce<BotJob | undefined>((first, job) => (!first || (job.nextAt ?? 0) < (first.nextAt ?? 0) ? job : first), undefined);
/** The run that says what a bot is up to: the one it is on, else its latest that ended. */
export const lastRun = (runs: readonly BotRun[], botId: string) => runs.filter((run) => run.botId === botId && run.endedAt !== null)
  .reduce<BotRun | undefined>((latest, run) => (!latest || (run.endedAt ?? 0) > (latest.endedAt ?? 0) ? run : latest), undefined);
