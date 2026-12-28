import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Brain, Clock, Download, FoldVertical, Info, Loader2, RefreshCw, UserRound } from "lucide-react";
import { compactSessionAgent, fetchSessionAgentsCost, type SessionAgentsCost, type SessionAgentUsage, type SessionContext, type SessionCost } from "../serverApi";
import { SESSION_AGENTS_PROTOCOL, sessionAgent } from "../../server/lib/session-agents.js";
import { AgentIcon } from "../icons/AgentIcon";
import { AsyncButton } from "../ui/AsyncButton";
import { useDelayedLoading } from "../ui/useDelayedLoading";
import { useExclusiveMenu } from "../ui/menuBus";
import { agentBrand, barColor } from "../panels/UsageMenu";
import { estimatedRatesNote, fmtCost, fmtTokens } from "../panels/UsageSpend";
import { hasPendingPermission } from "../state/permissionPrompts";
import { DEFAULT_TILE_USAGE, useStore } from "../state/store";
import { notify } from "../state/notifications";
import { deviceHost } from "../devices";
import { updateDeviceAgent } from "../deviceAgentUpdate";
import { Slider } from "../ui/Slider";
import { Switch } from "../ui/Switch";
import { detectPermissionPrompt } from "../terminal/permissionPrompts";
import { paneLines } from "../terminal/paneMode";

// The status bar's agent usage: every coding agent running in the tile's tmux
// session (or its window), each with its own conversation's tokens, cost and
// context fill, plus the session's totals. It opens upward, above the bar,
// with the top bar's Agent usage card styling. It reads this device's agent
// data only, so a tile on another device shows no item.

// The summary refreshes slowly while the tile is on screen, the open panel
// faster, and quickly while an agent compacts.
const SUMMARY_MS = 30_000;
const OPEN_MS = 10_000;
const COMPACTING_MS = 3_000;
// The first retry after a failed read; each further one waits twice as long.
const RETRY_MS = 4_000;
// A compaction not seen working this soon after the keys went in is taken
// as done (or already over between two reads); none outlasts the cap.
const COMPACT_START_MS = 15_000;
const COMPACT_CAP_MS = 120_000;
const PANEL_WIDTH = 340;
const EDGE = 12;
// The agent pane each tile pins to its status bar, kept for the app's run so
// the pick survives the bar remounting.
const contextPins = new Map<string, string>();
// Rows read from the bottom of a pane for an approval prompt.
const SCREEN_ROWS = 60;

// Auto compact, set on each agent's card: once its context reaches the
// agent's percent, the app compacts it as a click on Compact would. Claude
// Code's compact goes through the device's queue, which also waits for an
// empty input box; other agents are compacted only while idle with no
// approval prompt on screen. The slider moves in steps of AUTO_STEP, and
// turning it on starts at AUTO_DEFAULT.
const AUTO_MIN = 30;
const AUTO_MAX = 90;
const AUTO_STEP = 10;
// A percent saved off the steps (an older version's slider moved by 1) is
// read as its nearest step, so the slider and the trigger agree.
const onAutoStep = (percent: number) => Math.min(AUTO_MAX, Math.max(AUTO_MIN, Math.round(percent / AUTO_STEP) * AUTO_STEP));
const AUTO_DEFAULT = 70;

/** The setting's key for one agent: its device, session, pane and agent. */
export function autoCompactKey(host: string, session: string, pane: string, agent: string): string {
  return `${host}\n${session}\n${pane}\n${agent}`;
}

/** Whether any agent of the session has auto compact on, so its tile keeps reading it. */
export function useSessionAutoCompact(host: string, session: string): boolean {
  const prefix = `${host}\n${session}\n`;
  return useStore((state) => Object.keys(state.tileUsageAutoCompact).some((key) => key.startsWith(prefix)));
}
// An agent compacted on its own is not again until a reading shows its
// context below the percent (a compact leaves the last, full reading in place
// until the next turn, or reports the compaction's own large request), or a
// reading this long after still shows it full.
const AUTO_REARM_MS = 15 * 60_000;
// The auto compacts started, by device and pane, for the app's run: every
// tile of one session shares them, so one reading starts one compact.
interface AutoCompact { agent: string; at: number }
const autoCompacts = new Map<string, AutoCompact>();
const autoPending = new Set<string>();

type Usage = SessionAgentUsage["usage"];
const priced = (usage: Usage): usage is SessionCost => !!usage && "found" in usage;

function costLabel(cost: number | null | undefined, pricedCost: number | undefined): string {
  if (cost !== null && cost !== undefined) return fmtCost(cost);
  return pricedCost && pricedCost > 0 ? `${fmtCost(pricedCost)}+` : "Unpriced";
}

function agentCostTitle(cost: SessionCost): string {
  return [
    "Cost of this conversation.",
    cost.pricingBasis === "standard-api-short-context" ? "API estimate (short context), not billed spend." : null,
    cost.cost === null ? `No verified rate for ${(cost.unpricedModels ?? []).join(", ")}; the amount is a lower bound.` : null,
    estimatedRatesNote(cost.estimatedModels),
  ].filter(Boolean).join(" ");
}

/** Whether the agent compacted its conversation and has not replied since. */
const isCompacted = (usage: Usage): boolean => priced(usage) && usage.found && usage.compactedAt !== undefined;
const COMPACTED_NOTE = "Compacted. The context is measured again with the next reply.";

function contextPercent(context: SessionContext | null | undefined): number | null {
  return context?.window ? Math.round((context.tokens / context.window) * 100) : null;
}

function windowNote(context: SessionContext): string {
  switch (context.windowBasis) {
    case "agent-recorded": return "Context window as the agent recorded it.";
    case "auto-compact": return "Claude Code's default auto-compact window. A window changed with /autocompact is not known here.";
    case "long-context": return "The 1M window of the long-context variant: this conversation already passed 200K.";
    case "assumed": return "This model is newer than this build: its context window is assumed to match current Claude models.";
    case "documented": return "The model's documented context window.";
    default: return "The model's context window is not known.";
  }
}

interface Compacting { since: number; sawBusy: boolean }

// Why one agent cannot be compacted now, or null. The device checks the same
// before typing; this keeps the button honest without a round trip. `queue`
// marks the one reason that passes on its own (it is working): a click then
// asks the device to compact once the agent is idle.
function compactBlocked(entry: SessionAgentUsage, tileId: string, compacting: boolean, canQueue = true): { reason: string; queue: boolean } | null {
  const agent = sessionAgent(entry.agent);
  const label = agent?.label ?? "This agent";
  const no = (reason: string) => ({ reason, queue: false });
  if (!agent?.compact) return no(`${label} has no compact command.`);
  if (compacting) return no("Compacting...");
  if (!entry.active) return no("Only the active pane of a window can be compacted. Select this pane in tmux first.");
  if (entry.inMode) return no("The pane is in copy mode. Leave it first.");
  if (hasPendingPermission(tileId)) return no("Waiting on an approval prompt. Answer it first.");
  if (entry.state === "busy") return canQueue ? { reason: `${label} is working. Click to compact once it is idle.`, queue: true } : no(`${label} is working. Compact once it is idle.`);
  if (entry.state !== "idle") return no(`Not sure ${label} is idle, so it cannot be compacted now.`);
  return null;
}

// Which agent's context the status bar shows: one picked by hand, or Auto
// (the fullest). Same radio as the top bar's Agent usage limits.
interface ContextPin { pinned: boolean; auto: boolean; onToggle: () => void }

function ContextMeter({ context, onCompact, action, disabled, agentName, pin, autoAt }: {
  context: SessionContext; onCompact: () => void; action: string; disabled: boolean; agentName: string; pin: ContextPin | null; autoAt: number | null;
}) {
  const percent = contextPercent(context);
  const shown = percent === null ? null : Math.min(100, Math.max(0, percent));
  const limit = context.window ? fmtTokens(context.window) : null;
  const text = percent === null ? `${fmtTokens(context.tokens)} tokens` : `${percent}% of ${limit}`;
  const title = `${agentName} context: ${fmtTokens(context.tokens)} tokens${limit ? ` of ${limit}` : ""}. ${windowNote(context)}${autoAt === null ? "" : ` Auto compacts at ${autoAt}%.`}`;
  return (
    <div className="usage-bar-row tile-usage-context">
      <div className="usage-bar-top">
        <span className="usage-bar-text" title={title}>
          <span className="usage-bar-label">Context</span>
          <span className="usage-bar-pct">{text}</span>
        </span>
        {pin ? (
          <button
            type="button"
            className={`usage-pin ${pin.pinned ? "on" : ""} ${pin.auto ? "is-auto" : ""}`}
            aria-pressed={pin.pinned}
            aria-label={`Show ${agentName}'s context in the status bar`}
            title={pin.pinned ? "Shown in the status bar. Click to go back to Auto" : pin.auto ? "Shown in the status bar automatically (fullest context). Click to keep showing this one" : "Show this context in the status bar"}
            onClick={pin.onToggle}
          >
            {pin.auto ? <span className="usage-pin-auto">Auto</span> : null}
            <span className="usage-radio" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {shown === null ? null : (
        <button type="button" className="tile-usage-meter" disabled={disabled} title={action} aria-label={`${text} context used. ${action}`} onClick={onCompact}>
          <span className="usage-bar">
            <span className="usage-bar-fill" style={{ width: `${shown}%`, background: barColor(shown) }} />
            {autoAt === null ? null : <span className="tile-usage-auto-mark" style={{ left: `${autoAt}%` }} aria-hidden="true" />}
          </span>
        </button>
      )}
    </div>
  );
}

// One line under an agent's context: a switch and, while on, the percent its
// context is compacted at. `blocked` says why it cannot be set (an older device).
function AutoCompactRow({ agentName, autoAt, blocked, onChange }: {
  agentName: string; autoAt: number | null; blocked: string | null; onChange: (percent: number | null) => void;
}) {
  const on = autoAt !== null;
  const title = blocked ?? (on ? `Compacts ${agentName} on its own once its context reaches ${autoAt}%, as soon as it is idle.` : `Compact ${agentName} on its own once its context fills up.`);
  return (
    <div className={`tile-usage-auto ${blocked ? "is-blocked" : ""}`} title={title}>
      <span className="tile-usage-auto-label">Auto compact</span>
      <Switch small on={on} title={on ? `Turn off auto compact for ${agentName}` : `Auto compact ${agentName}`} onToggle={() => { if (!blocked) onChange(on ? null : AUTO_DEFAULT); }} />
      <Slider label={`${agentName} auto compact at`} min={AUTO_MIN} max={AUTO_MAX} step={AUTO_STEP} value={autoAt ?? AUTO_DEFAULT} disabled={!on || !!blocked}
        format={(value) => (on ? `${value}%` : "Off")} valueText={on ? `${autoAt}% of the context` : "Off"} onChange={(value) => onChange(value)} />
    </div>
  );
}

function AgentCard({ entry, multiWindow, tileId, compacting, error, onCompact, pin, canQueue, autoAt, auto }: {
  entry: SessionAgentUsage; multiWindow: boolean; tileId: string; compacting: boolean; error: string | undefined; onCompact: () => void; pin: ContextPin | null; canQueue: boolean;
  /** The percent this agent is compacted at on its own, or null. */
  autoAt: number | null;
  /** Its auto compact setting, or null when it cannot have one (no compact command, no context percent). */
  auto: { blocked: string | null; onChange: (percent: number | null) => void } | null;
}) {
  const brand = agentBrand(entry.agent, sessionAgent(entry.agent)?.label ?? entry.agent);
  const usage = entry.usage;
  const blocked = compactBlocked(entry, tileId, compacting, canQueue);
  // A compact the device holds until the agent is idle: the button cancels it.
  const queued = entry.compactQueued === true && !compacting;
  const action = queued ? `Compacts once ${brand.name} is idle. Click to cancel.` : blocked?.reason ?? `Compact ${brand.name}'s conversation`;
  const disabled = !queued && blocked !== null && !blocked.queue;
  const known = priced(usage) && usage.found ? usage : null;
  const tokens = known?.tokens ?? null;
  return (
    <div className="usage-card tile-usage-agent">
      {/* One line: who, its state, what it cost, and Compact. */}
      <div className="usage-card-head">
        <span className="usage-brand" style={{ color: brand.color }}><AgentIcon id={entry.agent} size={15} /></span>
        <span className="usage-name">{brand.name}</span>
        {multiWindow ? <span className="usage-plan">Window {entry.window}</span> : null}
        {entry.state === "busy" ? <span className="usage-plan">Working</span> : entry.state === "idle" ? <span className="usage-plan">Idle</span> : null}
        {known ? <span className="tile-usage-cost" title={agentCostTitle(known)}>
          {costLabel(known.cost, known.pricedCost)}
        </span> : null}
        <AsyncButton className={`btn btn-sm tile-usage-compact ${queued ? "is-queued" : ""}`} icon={queued ? Clock : FoldVertical} iconSize={12} loading={compacting} disabled={disabled} title={action} onClick={onCompact}>
          {compacting ? "Compacting" : queued ? "Queued" : blocked?.queue ? "When idle" : "Compact"}
        </AsyncButton>
      </div>
      {!usage || (priced(usage) && !usage.found) ? (
        <div className="usage-empty muted">No usage recorded for this conversation yet.</div>
      ) : !priced(usage) ? (
        <div className="usage-empty muted">The app cannot read {brand.name}'s usage.</div>
      ) : (
        <div className="usage-detail-rows">
          {/* Every token count on one line; the tooltip spells them out. */}
          {tokens ? <div className="tile-usage-tokens"
            title={`Input ${fmtTokens(tokens.input)} · Output ${fmtTokens(tokens.output)} · Cache read ${fmtTokens(tokens.cacheRead)} · Cache write ${fmtTokens(tokens.cacheWrite)}`}>
            <span><b>{fmtTokens(tokens.input)}</b> in</span>
            <span><b>{fmtTokens(tokens.output)}</b> out</span>
            <span>cache <b>{fmtTokens(tokens.cacheRead)}</b> / <b>{fmtTokens(tokens.cacheWrite)}</b></span>
          </div> : null}
          {usage.context ? <ContextMeter context={usage.context} onCompact={onCompact} action={action} disabled={disabled} agentName={brand.name} pin={pin} autoAt={autoAt} />
            : isCompacted(usage) ? (
              <div className="usage-bar-row tile-usage-context" title={COMPACTED_NOTE}>
                <div className="usage-bar-top">
                  <span className="usage-bar-text"><span className="usage-bar-label">Context</span><span className="usage-bar-pct">Compacted, measured with the next reply</span></span>
                </div>
                <span className="usage-bar" aria-hidden="true" />
              </div>
            ) : null}
          {auto ? <AutoCompactRow agentName={brand.name} autoAt={autoAt} blocked={auto.blocked} onChange={auto.onChange} /> : null}
          {entry.shared ? <p className="usage-estimate-note" role="note"><Info size={12} aria-hidden="true" /><span>Same conversation as another pane, counted once in the totals.</span></p> : null}
        </div>
      )}
      {error ? <div className="usage-err" role="alert">{error}</div> : null}
    </div>
  );
}

// The device's agent predates session usage: update it from here. The update
// keeps the port and role it runs with; when sudo needs a password it moves to
// a terminal, as adding a device does.
// `missing`: what the update brings, when the agent answers but lacks some of it.
function OutdatedAgent({ host, onUpdated, missing }: { host: string; onUpdated: () => void; missing?: string }) {
  const name = useStore((state) => state.devices.find((device) => deviceHost(device) === host || device.host === host)?.name ?? host);
  const [phase, setPhase] = useState<"idle" | "updating" | "terminal" | "failed">("idle");
  const [reason, setReason] = useState<string | null>(null);
  const update = async () => {
    setPhase("updating");
    setReason(null);
    const result = await updateDeviceAgent(host);
    if (result.ok) {
      setPhase("idle");
      notify({ category: "app", event: "setup-installed", title: "Agent updated", body: `${name} runs this app's agent now.` });
      onUpdated();
      return;
    }
    setPhase(result.terminal ? "terminal" : "failed");
    setReason(result.error);
  };
  return (
    <div className="tile-usage-outdated">
      <p><AlertTriangle size={14} className="sw-warn" aria-hidden="true" /><span>{missing ? `${name}'s PzzaCode agent is older than this app: ${missing} the update.` : `${name}'s PzzaCode agent is older than this app. Update it to see cost and context for these agents.`}</span></p>
      {phase === "terminal" ? <p className="muted">Finish the update in the terminal that opened, then refresh.</p> : null}
      {phase === "failed" && reason ? <div className="usage-err" role="alert">{reason}</div> : null}
      <AsyncButton className="btn btn-sm" icon={Download} iconSize={12} loading={phase === "updating"} onClick={() => void update()}>
        {phase === "updating" ? "Updating" : "Update agent"}
      </AsyncButton>
    </div>
  );
}

// The panel's position: above the trigger, left-aligned with it and kept
// inside the window.
function panelStyle(anchor: DOMRect): CSSProperties {
  const left = Math.max(EDGE, Math.min(anchor.left, window.innerWidth - PANEL_WIDTH - EDGE));
  return { position: "fixed", top: "auto", right: "auto", left, bottom: window.innerHeight - anchor.top + 6, width: PANEL_WIDTH, maxWidth: `calc(100vw - ${2 * EDGE}px)`, maxHeight: Math.max(160, anchor.top - 2 * EDGE) };
}

// host: the device the session runs on ("" = this one); its agents are read and
// compacted there, through that device's own agent.
// showUsage / showAccount: the status bar items Session usage and Account, which
// share this one read of the session's agents.
export function TileAgentUsage({ tileId, session, window: windowIndex, host, visible, showUsage = true, showAccount = false }: {
  tileId: string; session: string; window?: number; host: string; visible: boolean; showUsage?: boolean; showAccount?: boolean;
}) {
  const [data, setData] = useState<SessionAgentsCost | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The device's agent predates this route: the item stays, muted, to say so.
  const [outdated, setOutdated] = useState(false);
  const [loading, setLoading] = useState(false);
  // Reads failed in a row: a device that just woke up or reconnected is asked
  // again sooner than the next regular read.
  const [failures, setFailures] = useState(0);
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [compacting, setCompacting] = useState<Record<string, Compacting>>({});
  const [compactErrors, setCompactErrors] = useState<Record<string, string>>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const close = useCallback(() => setOpen(false), []);
  // The panel is placed from the button before it mounts: one mounted
  // unplaced is painted in a corner first and visibly jumps to its anchor.
  const toggle = () => {
    if (open) { setOpen(false); return; }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    setAnchor(rect);
    setOpen(true);
  };
  useExclusiveMenu(`tile-usage:${tileId}`, open, close);
  const showSpinner = useDelayedLoading(loading);
  // The refresh icon turns from a click (or a slow read) until the read is
  // done and its current turn ends, as the top bar's Agent usage does.
  const [spinning, setSpinning] = useState(false);
  useEffect(() => { if (showSpinner) setSpinning(true); }, [showSpinner]);
  useEffect(() => {
    if (!loading && spinning && window.matchMedia("(prefers-reduced-motion: reduce)").matches) setSpinning(false);
  }, [loading, spinning]);
  const shownItems = useStore((state) => state.tileUsageItems[tileId] ?? DEFAULT_TILE_USAGE);
  const showCost = shownItems.includes("cost");
  const showContext = shownItems.includes("context");
  // Each agent's auto compact percent, by autoCompactKey; any on keeps this tile reading.
  const autoSettings = useStore((state) => state.tileUsageAutoCompact);
  const autoOn = useSessionAutoCompact(host, session);
  // Read by the trigger at each new read, so dragging a slider never compacts mid-drag.
  const autoSettingsRef = useRef(autoSettings);
  useEffect(() => { autoSettingsRef.current = autoSettings; }, [autoSettings]);
  const [pinnedPane, setPinnedPane] = useState<string | null>(() => contextPins.get(tileId) ?? null);
  const pinPane = (pane: string | null) => {
    if (pane) contextPins.set(tileId, pane);
    else contextPins.delete(tileId);
    setPinnedPane(pane);
  };

  const load = useCallback((fresh = false) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    // A device that does not answer is given up on; unlike a read replaced by
    // a newer one or an unmount, that is an error to show and try again.
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 20_000);
    fetchSessionAgentsCost(session, windowIndex, controller.signal, fresh, host)
      .then((next) => { setData(next); setError(null); setOutdated(false); setFailures(0); })
      .catch((reason: unknown) => {
        if (controller.signal.aborted && !timedOut) return;
        setError(timedOut ? "This device did not answer in time." : reason instanceof Error ? reason.message : "Session usage is unavailable.");
        setOutdated(!timedOut && reason instanceof Error && reason.cause === 404);
        setFailures((count) => count + 1);
      })
      .finally(() => {
        clearTimeout(timeout);
        if (request.current === controller) { request.current = null; setLoading(false); }
      });
  }, [host, session, windowIndex]);
  useEffect(() => () => request.current?.abort(), []);

  // What the device's agent can do: queued compacts and the input check need
  // protocol 2, auto compact 3, the usage of an agent that changed folder 4.
  // This device's own agent is this build.
  const protocol = host ? (data?.protocol ?? 1) : SESSION_AGENTS_PROTOCOL;
  const canQueue = protocol >= 2;
  const canAuto = protocol >= 3;
  const findsMoved = protocol >= 4;
  const anyCompacting = Object.keys(compacting).length > 0;
  // With auto compact on for one of its agents, a tile off screen keeps
  // reading so they are compacted too.
  const interval = anyCompacting ? COMPACTING_MS : open ? OPEN_MS : visible || autoOn ? SUMMARY_MS : null;
  useEffect(() => {
    if (interval === null) return;
    load();
    const timer = setInterval(() => load(), interval);
    return () => clearInterval(timer);
  }, [interval, load]);
  useEffect(() => {
    if (!failures || outdated || interval === null) return;
    const delay = RETRY_MS * 2 ** (failures - 1);
    if (delay >= interval) return;
    const timer = setTimeout(() => load(), delay);
    return () => clearTimeout(timer);
  }, [failures, outdated, interval, load]);

  // A compaction ends when its agent was seen working and is idle again, or
  // when it was never seen working soon after the keys went in.
  useEffect(() => {
    if (!data || !anyCompacting) return;
    const now = Date.now();
    setCompacting((current) => {
      let changed = false;
      const next: Record<string, Compacting> = {};
      for (const [pane, state] of Object.entries(current)) {
        const entry = data.agents.find((agent) => agent.pane === pane);
        const sawBusy = state.sawBusy || entry?.state === "busy";
        const done = !entry || now - state.since > COMPACT_CAP_MS || (sawBusy && entry.state === "idle") || (!sawBusy && now - state.since > COMPACT_START_MS);
        if (done) { changed = true; continue; }
        if (sawBusy !== state.sawBusy) changed = true;
        next[pane] = { ...state, sawBusy };
      }
      return changed ? next : current;
    });
  }, [data, anyCompacting]);

  useLayoutEffect(() => {
    if (!open) return;
    // Follow the button when the window resizes; the first place is set on open.
    const place = () => { const rect = triggerRef.current?.getBoundingClientRect(); if (rect) setAnchor(rect); };
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // A click on Compact, or with `auto`, an auto compact for the context
  // reading made at auto.after. Resolves true once the device took it (sent,
  // queued, or already compacted since that reading).
  const compact = useCallback(async (entry: SessionAgentUsage, auto?: { after: number }): Promise<boolean> => {
    const blocked = compactBlocked(entry, tileId, compacting[entry.pane] !== undefined, canQueue);
    const cancel = !auto && entry.compactQueued === true;
    if (blocked && !blocked.queue && !cancel) return false;
    setCompactErrors((current) => Object.fromEntries(Object.entries(current).filter(([pane]) => pane !== entry.pane)));
    try {
      if (cancel) {
        await compactSessionAgent(session, windowIndex, entry.pane, AbortSignal.timeout(15_000), host, "cancel");
        load(true);
        return true;
      }
      // Working: the device holds the compact and sends it once the agent is
      // idle. Claude Code's auto compact always goes that way: the device
      // then also waits for its input box to be empty and on screen.
      const queue = blocked?.queue === true || (auto !== undefined && entry.agent === "claude");
      if (!queue) {
        // An approval prompt on the agent's screen would take the keys: read
        // the pane right before sending.
        const lines = await paneLines({ host, session, window: entry.window });
        let end = lines.length;
        while (end > 0 && !lines[end - 1].trim()) end--;
        if (detectPermissionPrompt({ rows: lines.slice(Math.max(0, end - SCREEN_ROWS), end) }, entry.agent)) {
          throw new Error("Waiting on an approval prompt. Answer it first.");
        }
      }
      const result = await compactSessionAgent(session, windowIndex, entry.pane, AbortSignal.timeout(15_000), host, queue ? "queue" : undefined, auto?.after);
      if (!result.queued && !result.alreadyCompacted) setCompacting((current) => ({ ...current, [entry.pane]: { since: Date.now(), sawBusy: false } }));
      load(true);
      return true;
    } catch (reason: unknown) {
      const message = reason instanceof Error ? reason.message : "Could not compact this agent.";
      setCompactErrors((current) => ({ ...current, [entry.pane]: auto ? `Auto compact: ${message}` : message }));
      return false;
    }
  }, [canQueue, compacting, host, load, session, tileId, windowIndex]);

  // Auto compact: each read, an agent whose context reached its own percent
  // is compacted, once per filling (see AUTO_REARM_MS). A failed try (an
  // approval prompt, typed text) is tried again on the next read.
  useEffect(() => {
    if (!data || !canAuto) return;
    const now = Date.now();
    for (const entry of data.agents) {
      const key = `${host}\n${entry.pane}`;
      const saved = autoSettingsRef.current[autoCompactKey(host, session, entry.pane, entry.agent)];
      const autoAt = saved === undefined ? undefined : onAutoStep(saved);
      if (autoAt === undefined) { autoCompacts.delete(key); continue; }
      const context = priced(entry.usage) && entry.usage.found ? entry.usage.context : null;
      const percent = contextPercent(context);
      const started = autoCompacts.get(key);
      // A new agent in the pane, or a reading under the percent, re-arms it.
      if (started && (started.agent !== entry.agent || percent === null || percent < autoAt)) autoCompacts.delete(key);
      if (!context || percent === null || percent < autoAt) continue;
      const armed = autoCompacts.get(key);
      if (armed && context.at <= armed.at + AUTO_REARM_MS) continue;
      if (autoPending.has(key) || entry.compactQueued || compacting[entry.pane] !== undefined) continue;
      const blocked = compactBlocked(entry, tileId, false, true);
      // Only Claude Code is queued while it works; another agent waits for
      // a read that finds it idle.
      if (blocked && !(blocked.queue && entry.agent === "claude")) continue;
      autoPending.add(key);
      void compact(entry, { after: context.at })
        .then((taken) => { if (taken) autoCompacts.set(key, { agent: entry.agent, at: now }); })
        .finally(() => autoPending.delete(key));
    }
    // A rerun on the same read (compacting changed) starts nothing twice:
    // autoPending, autoCompacts and compacting already name the agent.
  }, [data, canAuto, compact, compacting, host, session, tileId]);

  const agents = data?.agents ?? [];
  // No agent in the session: nothing to show in the bar.
  if (!open && !agents.length && !outdated) return null;
  const totals = data?.totals;
  // The context the status bar shows: the pinned agent while it still has
  // one, otherwise Auto, the fullest.
  const contexts = agents.flatMap((entry) => {
    const percent = priced(entry.usage) ? contextPercent(entry.usage.context) : null;
    return percent === null ? [] : [{ pane: entry.pane, percent }];
  });
  const autoContext = contexts.reduce<{ pane: string; percent: number } | null>((best, next) => (!best || next.percent > best.percent ? next : best), null);
  const pinnedContext = contexts.find((context) => context.pane === pinnedPane) ?? null;
  const barContext = pinnedContext ?? autoContext;
  // Every agent with a context was just compacted: the item keeps its place.
  const barCompacted = !barContext && agents.some((entry) => isCompacted(entry.usage));
  const barPercent = barContext ? Math.min(100, Math.max(0, barContext.percent)) : null;
  const pinFor = (pane: string): ContextPin | null => contexts.some((context) => context.pane === pane) ? {
    pinned: pinnedContext?.pane === pane,
    auto: !pinnedContext && autoContext?.pane === pane,
    onToggle: () => pinPane(pinnedContext?.pane === pane ? null : pane),
  } : null;
  const totalTokens = totals?.tokens ? totals.tokens.input + totals.tokens.output + totals.tokens.cacheRead + totals.tokens.cacheWrite : null;
  const summaryCost = totals && totals.priced ? costLabel(totals.cost, totals.pricedCost) : null;
  const label = outdated && !agents.length ? (error ?? "Update the agent on this device to see session usage.") : `Session usage: ${agents.length} agent${agents.length === 1 ? "" : "s"}${summaryCost ? `, ${summaryCost}` : ""}${totalTokens !== null ? `, ${fmtTokens(totalTokens)} tokens` : ""}${barContext ? `, context ${barContext.percent}%` : barCompacted ? ". Compacted: the context is measured again with the next reply" : ""}`;
  const multiWindow = new Set(agents.map((entry) => entry.window)).size > 1;
  // What an older device agent lacks.
  const missingFeatures = !data ? null : !canQueue ? "Compact when idle, its input check and auto compact need"
    : !canAuto ? "Auto compact needs" : !findsMoved ? "Finding the usage of an agent that changed folder needs" : null;
  // Each agent's own auto compact percent, and its switch and slider: only an
  // agent with a compact command whose context shows a percent, or that has a
  // percent set. Claude Code has no context reading between a compaction and
  // its next reply, so its row stays then too.
  const autoAtFor = (entry: SessionAgentUsage) => { const saved = autoSettings[autoCompactKey(host, session, entry.pane, entry.agent)]; return saved === undefined ? null : onAutoStep(saved); };
  const autoFor = (entry: SessionAgentUsage) => {
    const context = priced(entry.usage) && entry.usage.found ? entry.usage.context : null;
    const awaitingReply = entry.agent === "claude" && context === null;
    if (!sessionAgent(entry.agent)?.compact || (contextPercent(context) === null && !awaitingReply && autoAtFor(entry) === null)) return null;
    const key = autoCompactKey(host, session, entry.pane, entry.agent);
    return {
      blocked: canAuto ? null : "Update this device's PzzaCode agent to auto compact its agents.",
      onChange: (percent: number | null) => useStore.getState().setTileUsageAutoCompact(key, percent),
    };
  };
  // The accounts the session's agents run under, each once, for the Account item.
  const accounts = agents.flatMap((entry) => (entry.account ? [{ agent: entry.agent, ...entry.account }] : []))
    .filter((account, index, all) => all.findIndex((other) => other.label === account.label && other.email === account.email) === index);
  const accountTitle = accounts.map((account) => `${sessionAgent(account.agent)?.label ?? account.agent} runs as ${account.label}${account.email ? ` (${account.email})` : ""}`).join("\n");

  return <>
    {showAccount && accounts.length ? (
      <span className="tile-strip-account" title={accountTitle}>
        <UserRound size={11} aria-hidden="true" />
        <span>{accounts[0].label}{accounts.length > 1 ? ` +${accounts.length - 1}` : ""}</span>
      </span>
    ) : null}
    {showUsage ? <button ref={triggerRef} type="button" className={`tile-strip-usage ${open ? "is-open" : ""} ${outdated && !agents.length ? "is-muted" : ""}`} title={label} aria-label={label} aria-expanded={open} aria-haspopup="dialog"
      onMouseDown={(event) => event.stopPropagation()} onClick={toggle}>
      <Brain size={11} aria-hidden="true" />
      {showCost && summaryCost ? <span>{summaryCost}</span> : null}
      {showContext && barPercent !== null ? (
        <span className="usage-chip">
          <span className="usage-chip-meter">
            <span className="usage-chip-fill" style={{ width: `${barPercent}%`, background: barColor(barPercent) }} />
          </span>
          <span className="usage-chip-pct">{barContext?.percent}%</span>
        </span>
      ) : showContext && barCompacted ? (
        <span className="usage-chip"><span className="usage-chip-meter" /><span className="usage-chip-pct">Compacted</span></span>
      ) : null}
    </button> : null}
    {open && anchor ? createPortal(
      <div ref={panelRef} className="menu menu-panel tile-usage-menu" role="dialog" aria-label="Session usage" style={panelStyle(anchor)} onMouseDown={(event) => event.stopPropagation()}>
        <div className="menu-body usage-menu">
          <div className="usage-head menu-head">
            <span className="menu-head-title">Session usage</span>
            <div className="usage-tools">
              <button className="usage-refresh" onClick={() => { setSpinning(true); load(true); }} title="Refresh" disabled={loading || spinning} aria-busy={loading}>
                <RefreshCw size={13} className={spinning ? "sw-spin" : ""} onAnimationIteration={() => { if (!loading) setSpinning(false); }} />
              </button>
            </div>
          </div>
          {!data && !error ? (
            <div className="usage-empty">{showSpinner ? <Loader2 size={15} className="sw-spin" /> : null} Loading...</div>
          ) : error && !data ? (
            outdated ? <OutdatedAgent host={host} onUpdated={() => load(true)} /> : <div className="usage-empty"><AlertTriangle size={15} className="sw-warn" /> {error}</div>
          ) : !agents.length ? (
            <div className="usage-empty muted">No coding agents are running in this session.</div>
          ) : <>
            {missingFeatures ? <OutdatedAgent host={host} missing={missingFeatures} onUpdated={() => load(true)} /> : null}
            {/* The header stays put; only the agents scroll, however many run. */}
            <div className="tile-usage-list">
              {agents.map((entry) => (
                <AgentCard key={entry.pane} entry={entry} multiWindow={multiWindow} tileId={tileId} compacting={compacting[entry.pane] !== undefined}
                  error={compactErrors[entry.pane]} onCompact={() => void compact(entry)} pin={pinFor(entry.pane)} canQueue={canQueue}
                  autoAt={canAuto ? autoAtFor(entry) : null} auto={autoFor(entry)} />
              ))}
            </div>
            {error ? <div className="usage-err" role="alert">{error}</div> : null}
          </>}
          <div className="usage-footer tile-usage-footer">
            <span>Status bar</span>
            <span className="tile-usage-toggle">Cost <Switch small on={showCost} onToggle={() => useStore.getState().setTileUsageShown(tileId, "cost", !showCost)} title="Show cost in this session's status bar" /></span>
            <span className="tile-usage-toggle">Context <Switch small on={showContext} onToggle={() => useStore.getState().setTileUsageShown(tileId, "context", !showContext)} title="Show context in this session's status bar" /></span>
          </div>
        </div>
      </div>,
      document.body,
    ) : null}
  </>;
}
