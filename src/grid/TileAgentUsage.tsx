import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Brain, FoldVertical, Info, Loader2, RefreshCw } from "lucide-react";
import { compactSessionAgent, fetchSessionAgentsCost, type SessionAgentsCost, type SessionAgentUsage, type SessionContext, type SessionCost } from "../serverApi";
import { sessionAgent } from "../../server/lib/session-agents.js";
import { AgentIcon } from "../icons/AgentIcon";
import { AsyncButton } from "../ui/AsyncButton";
import { useDelayedLoading } from "../ui/useDelayedLoading";
import { useExclusiveMenu } from "../ui/menuBus";
import { agentBrand, barColor } from "../panels/UsageMenu";
import { fmtCost, fmtTokens } from "../panels/UsageSpend";
import { hasPendingPermission } from "../state/permissionPrompts";
import { useStore } from "../state/store";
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
  ].filter(Boolean).join(" ");
}

function contextPercent(context: SessionContext | null | undefined): number | null {
  return context?.window ? Math.round((context.tokens / context.window) * 100) : null;
}

function windowNote(context: SessionContext): string {
  switch (context.windowBasis) {
    case "agent-recorded": return "Context window as the agent recorded it.";
    case "auto-compact": return "Claude Code's default auto-compact window. A window changed with /autocompact is not known here.";
    case "long-context": return "The 1M window of the long-context variant: this conversation already passed 200K.";
    case "documented": return "The model's documented context window.";
    default: return "The model's context window is not known.";
  }
}

interface Compacting { since: number; sawBusy: boolean }

// Why one agent cannot be compacted now, or null. The device checks the same
// before typing; this keeps the button honest without a round trip.
function compactBlocked(entry: SessionAgentUsage, tileId: string, compacting: boolean): string | null {
  const agent = sessionAgent(entry.agent);
  const label = agent?.label ?? "This agent";
  if (!agent?.compact) return `${label} has no compact command.`;
  if (compacting) return "Compacting...";
  if (!entry.active) return "Only the active pane of a window can be compacted. Select this pane in tmux first.";
  if (entry.inMode) return "The pane is in copy mode. Leave it first.";
  if (hasPendingPermission(tileId)) return "Waiting on an approval prompt. Answer it first.";
  if (entry.state === "busy") return `${label} is working. Compact once it is idle.`;
  if (entry.state !== "idle") return `Not sure ${label} is idle, so it cannot be compacted now.`;
  return null;
}

// Which agent's context the status bar shows: one picked by hand, or Auto
// (the fullest). Same radio as the top bar's Agent usage limits.
interface ContextPin { pinned: boolean; auto: boolean; onToggle: () => void }

function ContextMeter({ context, onCompact, blocked, agentName, pin }: {
  context: SessionContext; onCompact: () => void; blocked: string | null; agentName: string; pin: ContextPin | null;
}) {
  const percent = contextPercent(context);
  const shown = percent === null ? null : Math.min(100, Math.max(0, percent));
  const limit = context.window ? fmtTokens(context.window) : null;
  const text = percent === null ? `${fmtTokens(context.tokens)} tokens` : `${percent}% of ${limit}`;
  const title = `${agentName} context: ${fmtTokens(context.tokens)} tokens${limit ? ` of ${limit}` : ""}. ${windowNote(context)}`;
  const action = blocked ?? `Compact ${agentName}'s conversation`;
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
        <button type="button" className="tile-usage-meter" disabled={blocked !== null} title={action} aria-label={`${text} context used. ${action}`} onClick={onCompact}>
          <span className="usage-bar">
            <span className="usage-bar-fill" style={{ width: `${shown}%`, background: barColor(shown) }} />
          </span>
        </button>
      )}
    </div>
  );
}

function AgentCard({ entry, multiWindow, tileId, compacting, error, onCompact, pin }: {
  entry: SessionAgentUsage; multiWindow: boolean; tileId: string; compacting: boolean; error: string | undefined; onCompact: () => void; pin: ContextPin | null;
}) {
  const brand = agentBrand(entry.agent, sessionAgent(entry.agent)?.label ?? entry.agent);
  const usage = entry.usage;
  const blocked = compactBlocked(entry, tileId, compacting);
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
        <AsyncButton className="btn btn-sm tile-usage-compact" icon={FoldVertical} iconSize={12} loading={compacting} disabled={blocked !== null} title={blocked ?? `Compact ${brand.name}'s conversation`} onClick={onCompact}>
          {compacting ? "Compacting" : "Compact"}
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
          {usage.context ? <ContextMeter context={usage.context} onCompact={onCompact} blocked={blocked} agentName={brand.name} pin={pin} /> : null}
          {entry.shared ? <p className="usage-estimate-note" role="note"><Info size={12} aria-hidden="true" /><span>Same conversation as another pane, counted once in the totals.</span></p> : null}
        </div>
      )}
      {error ? <div className="usage-err" role="alert">{error}</div> : null}
    </div>
  );
}

// The panel's position: above the trigger, left-aligned with it and kept
// inside the window.
function panelStyle(anchor: DOMRect): CSSProperties {
  const left = Math.max(EDGE, Math.min(anchor.left, window.innerWidth - PANEL_WIDTH - EDGE));
  return { position: "fixed", top: "auto", right: "auto", left, bottom: window.innerHeight - anchor.top + 6, width: PANEL_WIDTH, maxWidth: `calc(100vw - ${2 * EDGE}px)`, maxHeight: Math.max(160, anchor.top - 2 * EDGE) };
}

export function TileAgentUsage({ tileId, session, window: windowIndex, visible }: { tileId: string; session: string; window?: number; visible: boolean }) {
  const [data, setData] = useState<SessionAgentsCost | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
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
  const showCost = useStore((state) => state.tileUsageShowCost);
  const showContext = useStore((state) => state.tileUsageShowContext);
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
    // A device that does not answer is given up on, like an unmount aborts.
    const timeout = setTimeout(() => controller.abort(), 20_000);
    fetchSessionAgentsCost(session, windowIndex, controller.signal, fresh)
      .then((next) => { setData(next); setError(null); })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : "Session usage is unavailable.");
      })
      .finally(() => {
        clearTimeout(timeout);
        if (request.current === controller) { request.current = null; setLoading(false); }
      });
  }, [session, windowIndex]);
  useEffect(() => () => request.current?.abort(), []);

  const anyCompacting = Object.keys(compacting).length > 0;
  const interval = anyCompacting ? COMPACTING_MS : open ? OPEN_MS : visible ? SUMMARY_MS : null;
  useEffect(() => {
    if (interval === null) return;
    load();
    const timer = setInterval(() => load(), interval);
    return () => clearInterval(timer);
  }, [interval, load]);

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

  const compact = useCallback(async (entry: SessionAgentUsage) => {
    if (compactBlocked(entry, tileId, compacting[entry.pane] !== undefined)) return;
    setCompactErrors((current) => Object.fromEntries(Object.entries(current).filter(([pane]) => pane !== entry.pane)));
    try {
      // An approval prompt on the agent's screen would take the keys: read
      // the pane right before sending, as the device cannot.
      const lines = await paneLines({ session, window: entry.window });
      let end = lines.length;
      while (end > 0 && !lines[end - 1].trim()) end--;
      if (detectPermissionPrompt({ rows: lines.slice(Math.max(0, end - SCREEN_ROWS), end) }, entry.agent)) {
        throw new Error("Waiting on an approval prompt. Answer it first.");
      }
      await compactSessionAgent(session, windowIndex, entry.pane, AbortSignal.timeout(15_000));
      setCompacting((current) => ({ ...current, [entry.pane]: { since: Date.now(), sawBusy: false } }));
      load(true);
    } catch (reason: unknown) {
      setCompactErrors((current) => ({ ...current, [entry.pane]: reason instanceof Error ? reason.message : "Could not compact this agent." }));
    }
  }, [compacting, load, session, tileId, windowIndex]);

  const agents = data?.agents ?? [];
  // No agent in the session: nothing to show in the bar.
  if (!open && !agents.length) return null;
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
  const barPercent = barContext ? Math.min(100, Math.max(0, barContext.percent)) : null;
  const pinFor = (pane: string): ContextPin | null => contexts.some((context) => context.pane === pane) ? {
    pinned: pinnedContext?.pane === pane,
    auto: !pinnedContext && autoContext?.pane === pane,
    onToggle: () => pinPane(pinnedContext?.pane === pane ? null : pane),
  } : null;
  const totalTokens = totals?.tokens ? totals.tokens.input + totals.tokens.output + totals.tokens.cacheRead + totals.tokens.cacheWrite : null;
  const summaryCost = totals && totals.priced ? costLabel(totals.cost, totals.pricedCost) : null;
  const label = `Session usage: ${agents.length} agent${agents.length === 1 ? "" : "s"}${summaryCost ? `, ${summaryCost}` : ""}${totalTokens !== null ? `, ${fmtTokens(totalTokens)} tokens` : ""}${barContext ? `, context ${barContext.percent}%` : ""}`;
  const multiWindow = new Set(agents.map((entry) => entry.window)).size > 1;

  return <>
    <button ref={triggerRef} type="button" className={`tile-strip-usage ${open ? "is-open" : ""}`} title={label} aria-label={label} aria-expanded={open} aria-haspopup="dialog"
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
      ) : null}
    </button>
    {open && anchor ? createPortal(
      <div ref={panelRef} className="menu menu-panel tile-usage-menu" role="dialog" aria-label="Session usage" style={panelStyle(anchor)} onMouseDown={(event) => event.stopPropagation()}>
        <div className="menu-body usage-menu">
          <div className="usage-head menu-head">
            <span className="menu-head-title">Session usage</span>
            <div className="usage-tools">
              <button className="usage-refresh" onClick={() => load(true)} title="Refresh" disabled={loading} aria-busy={loading}>
                <RefreshCw size={13} className={showSpinner ? "sw-spin" : ""} />
              </button>
            </div>
          </div>
          {!data && !error ? (
            <div className="usage-empty">{showSpinner ? <Loader2 size={15} className="sw-spin" /> : null} Loading...</div>
          ) : error && !data ? (
            <div className="usage-empty"><AlertTriangle size={15} className="sw-warn" /> {error}</div>
          ) : !agents.length ? (
            <div className="usage-empty muted">No coding agents are running in this session.</div>
          ) : <>
            {/* The header stays put; only the agents scroll, however many run. */}
            <div className="tile-usage-list">
              {agents.map((entry) => (
                <AgentCard key={entry.pane} entry={entry} multiWindow={multiWindow} tileId={tileId} compacting={compacting[entry.pane] !== undefined}
                  error={compactErrors[entry.pane]} onCompact={() => void compact(entry)} pin={pinFor(entry.pane)} />
              ))}
            </div>
            {error ? <div className="usage-err" role="alert">{error}</div> : null}
          </>}
          <div className="usage-footer tile-usage-footer">
            <span>Status bar</span>
            <span className="tile-usage-toggle">Cost <Switch small on={showCost} onToggle={() => useStore.getState().setTileUsageShowCost(!showCost)} title="Show cost in the status bar" /></span>
            <span className="tile-usage-toggle">Context <Switch small on={showContext} onToggle={() => useStore.getState().setTileUsageShowContext(!showContext)} title="Show context in the status bar" /></span>
          </div>
        </div>
      </div>,
      document.body,
    ) : null}
  </>;
}
