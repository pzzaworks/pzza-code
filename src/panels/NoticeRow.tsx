import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, CircleSlash, FileDiff, Loader2, X } from "lucide-react";
import { sessionAgent } from "../../server/lib/session-agents.js";
import { AgentIcon } from "../icons/AgentIcon";
import { agentColor } from "../sessionMeta";
import { useNotifications, type Notice } from "../state/notifications";
import { sessionTileById, useStore } from "../state/store";
import { asksYesNo } from "../../server/lib/agent-last-words.js";
import { answerAgent, type AgentAnswer } from "../terminal/agentReply";
import { DeviceIcon } from "../ui/DeviceIcon";
import { activityAgent, LiveSessionIcon, useSessionActivity } from "../ui/LiveSessionIcon";
import { PermissionNoticeActions, useNoticeWaiting } from "../ui/PermissionPrompt";
import { timeAgo } from "../ui/timeAgo";
import { openNotice, runNoticeAction } from "./noticeActions";
import "./Notices.css";

const ICON_SIZE = 16;

/** The agent's logo at rest, for a notice whose agent no longer runs in its session. */
function StillIcon({ agent }: { agent: NonNullable<Notice["agent"]> }) {
  return <span className="notification-agent" style={{ color: agentColor(agent) ?? "var(--text)" }} title={sessionAgent(agent)?.label}><AgentIcon id={agent} size={ICON_SIZE} /></span>;
}

/** The notice's session as its tile shows it: moving while it works, asleep while idle. */
function SessionIcon({ agent, session, window: windowIndex, host }: { agent: Notice["agent"]; session: string; window?: number; host?: string }) {
  const activity = useSessionActivity(session, windowIndex, host);
  if (agent && activityAgent(activity) !== agent) return <StillIcon agent={agent} />;
  return activity ? <span className="notification-agent"><LiveSessionIcon session={session} window={windowIndex} host={host} size={ICON_SIZE} /></span> : null;
}

function NoticeIcon({ item }: { item: Notice }) {
  const tile = useStore((state) => item.category === "terminal" && item.target?.tileId ? sessionTileById(state.tiles, item.target.tileId) : undefined);
  if (tile) return <SessionIcon agent={item.agent} session={tile.session ?? tile.name} window={tile.window} host={tile.host} />;
  return item.agent ? <StillIcon agent={item.agent} /> : null;
}

/** Yes and No for a question the agent ended its turn with, sent to its chat. */
function YesNo({ item, agent, tileId }: { item: Notice; agent: NonNullable<Notice["agent"]>; tileId: string }) {
  const [sending, setSending] = useState<AgentAnswer | null>(null);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const send = async (answer: AgentAnswer) => {
    setSending(answer);
    setError("");
    try {
      await answerAgent(tileId, agent, answer);
      const notifications = useNotifications.getState();
      notifications.update(item.id, { reply: answer });
      notifications.read(item.id);
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : "The answer could not be sent.");
    } finally {
      if (mounted.current) setSending(null);
    }
  };
  const icon = (answer: AgentAnswer) => sending === answer ? <Loader2 size={13} className="perm-spin" aria-hidden="true" />
    : answer === "Yes" ? <Check size={13} aria-hidden="true" /> : <CircleSlash size={13} aria-hidden="true" />;
  return <>
    <div className="perm-choices" role="group" aria-label="Answers">
      <button type="button" className="perm-btn perm-btn-allow" disabled={!!sending} onClick={() => void send("Yes")}>{icon("Yes")}<span>Yes</span></button>
      <button type="button" className="perm-btn perm-btn-deny" disabled={!!sending} onClick={() => void send("No")}>{icon("No")}<span>No</span></button>
    </div>
    {error ? <p className="perm-status perm-status-error" role="alert">{error}</p> : null}
  </>;
}

// Frames of tables and boxes an agent drew say nothing on one line of text.
const BOX_DRAWING = /[\u2500-\u257f]+/g;
const oneLine = (text: string) => text.replace(BOX_DRAWING, " ").replace(/\s+/g, " ").trim();

/**
 * One notice. In the panel its title is one line and its text three; Settings
 * shows the whole title and six lines of text, with
 * Show more when there is more (measured, so short notices never offer it).
 * Clicking the card opens the related terminal or page and closes the panel.
 * A notice with nothing to open shows its full text in Settings instead, when
 * clicked in the panel. Its buttons act without leaving the panel.
 */
export function NoticeRow({ item, readOnly, latest, openDetails, onOpened }: {
  item: Notice;
  readOnly: boolean;
  /** Whether this is the newest notice of its tile: only that one is answered. */
  latest: boolean;
  openDetails?: () => void;
  onOpened?: () => void;
}) {
  const body = useRef<HTMLSpanElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const waiting = useNoticeWaiting(item);
  const tileId = item.target?.tileId;
  // A session in its own window has its terminal there.
  const here = useStore((state) => !!tileId && state.tiles.some((tile) => tile.id === tileId) && !state.detachedTiles.includes(tileId));
  useLayoutEffect(() => {
    const element = body.current;
    if (!element || !readOnly) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [readOnly, item.body, waiting]);

  const related = !!(item.target?.section || item.target?.botId || tileId);
  const review = item.action?.kind === "review-changes" && !!tileId;
  const permission = item.action?.kind === "permission";
  // Read means it was dealt with in the terminal, or left as it is.
  const asking = !!item.agent && here && latest && !waiting && !item.read && !item.reply && item.category === "terminal" && item.event !== "terminal-exit" && asksYesNo(item.body);
  // A title that already names its session needs no second line for it.
  const source = item.source && !item.title.includes(item.source) ? item.source : undefined;
  const open = () => {
    if (related) { openNotice(item); onOpened?.(); return; }
    useNotifications.getState().read(item.id);
    if (!readOnly) openDetails?.();
  };
  return <article className={`notification-row ${item.read ? "" : "unread"} ${permission ? "notification-row-permission" : ""}`}>
    <button type="button" className="notification-content" onClick={open}>
      <span className="notification-title">
        <NoticeIcon item={item} />
        <strong title={readOnly ? undefined : item.title}>{item.title}</strong>
        {!item.read ? <span className="notification-new">New</span> : null}
        <time dateTime={new Date(item.createdAt).toISOString()} title={new Date(item.createdAt).toLocaleString()}>{timeAgo(item.createdAt, Date.now())}</time>
      </span>
      {source || item.device ? <span className="notification-origin">
        {source ? <span className="notification-source" title={source}>{source}</span> : null}
        {source && item.device ? <span className="notification-origin-sep" aria-hidden="true">·</span> : null}
        {item.device ? <span className="notification-device"><DeviceIcon host={item.device.host} size={9} />{item.device.name}</span> : null}
      </span> : null}
      {waiting ? null : <span ref={body} className={`notification-body ${expanded ? "" : readOnly ? "is-clamped-long" : "is-clamped"}`}>{expanded ? item.body.trim() : oneLine(item.body)}</span>}
    </button>
    {readOnly && !waiting && (overflows || expanded) ? <button type="button" className="notification-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Show less" : "Show more"}</button> : null}
    <div className="notification-row-actions">
      <button type="button" className="dismiss-btn notification-dismiss" aria-label={`Dismiss ${item.title}`} onClick={() => useNotifications.getState().remove(item.id)}><X size={16} /></button>
    </div>
    {permission ? <PermissionNoticeActions notice={item} /> : null}
    {item.reply ? <p className="perm-outcome perm-outcome-answered"><Check size={12} aria-hidden="true" />Answered “{item.reply}” from here</p> : null}
    {asking || review ? <div className="notice-foot">
      {asking && item.agent && tileId ? <YesNo item={item} agent={item.agent} tileId={tileId} /> : null}
      {review ? <div className="notice-actions">
        <button type="button" className="notice-btn" onClick={() => { runNoticeAction(item); onOpened?.(); }}><FileDiff size={13} aria-hidden="true" />Review changes</button>
      </div> : null}
    </div> : null}
  </article>;
}
