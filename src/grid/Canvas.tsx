import { agentLabelOf } from "../state/agentSessions";
import { activityAgent, IdleVeil, LiveSessionIcon, WorkTracker, runningAgent, useSessionActivity } from "../ui/LiveSessionIcon";
import { ResolveConflictsButton } from "../ui/ResolveConflictsButton";
import { useDelayedLoading } from "../ui/useDelayedLoading";
import { DeviceIcon } from "../ui/DeviceIcon";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type HTMLAttributes, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MotionConfig, motion } from "framer-motion";
import {
  Copy,
  EyeOff,
  FileCode,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  ClipboardPaste,
  ArrowDown,
  ArrowUp,
  ArrowRightLeft,
  CircleCheck,
  CircleDashed,
  CircleX,
  FileDiff,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestCreateArrow,
  GitPullRequestDraft,
  Loader2,
  Maximize2,
  Minimize2,
  PictureInPicture2,
  Send,
  TriangleAlert,
  X,
  type LucideIcon,
  Globe,
} from "lucide-react";
import { TerminalIcon } from "../icons/TerminalIcon";
import { fileTileFolder, fileTilePath, isFileTile, isSessionTile, sessionTileById, tileFolder, useStore, workspaceSpans, type FileTile, type Session, type Tile } from "../state/store";
import { useSessionFolders } from "../state/sessionFolders";
import { usePermissionPrompts } from "../state/permissionPrompts";
import { openTerminalInFileTile, useFileTileConversions } from "../openFiles";
import { deviceForHost, deviceNameFor } from "../devices";
import { moveInMenu, useMenuFocus } from "../ui/menuKeyboard";
import { Modal } from "../ui/Modal";
import { MoveSessionDialog } from "./MoveSessionDialog";
import { moveTargets } from "../sessionMove";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { copyToClipboard, Terminal } from "../terminal/Terminal";
import { TileCodePanel } from "../lazySurfaces";
import { CodeSplitHandle } from "./CodeSplitHandle";
import { FooterPorts } from "./FooterPorts";
import { showTilePage, TilePage } from "./TilePage";
import { editorOpen } from "./pageAddress";
import { useSessionPorts } from "./sessionPorts";
import { duplicateSession, fetchSessionPath, killSession, locateWindows, type GitFolderStatus, type GitRemoteInfo, type KillOutcome } from "../serverApi";
import { terminateTarget } from "../windowIdentity";
import { openWebPage } from "../tileGit";
import { editsSentence } from "../gitEdits";
import { EditsCount } from "../ui/EditsCount";
import { registerAppControlHandler, registerAppControlState } from "../appControlRuntime";
import { confirmEditorDiscard, hasUnsavedEditors } from "../editorChanges";
import { confirmAction } from "../ui/ConfirmDialog";
import { attachCommand, sessionConnection } from "../connection";
import { HAS_TAURI } from "../tauriEnv";
import { placeTileWindow } from "../tileWindows";
import { inGrid } from "../tilePlace";
import { scrollToTile } from "./scrollToTile";
import {
  renameStartValue,
  SESSION_FOLLOWED_EVENT,
  sessionDisplayName,
  type TileStatus,
} from "../sessionMeta";
import { existingWorkspaceId, tileInWorkspace, tileWorkspaceId, wsKeyOf } from "../workspaces";
import { useWorkspaceIconSet, workspaceIcon } from "../workspaceIcons";
import { digitFromCode, IS_MAC, isTileModifier, tileBadge } from "../shortcuts";
import { switchTilePart, useTilePartShortcut } from "./tileFocus";
import { useDictation } from "../state/dictation";
import { DictationButton } from "../ui/Dictation";
import { useExclusiveMenu } from "../ui/menuBus";
import { useNotifications } from "../state/notifications";
import { waitingSessions, type WaitingSession } from "./waiting";
import { closeHubs, hubOnScreen } from "../ui/hubStack";
import { TileWaiting } from "./TileWaiting";
import { useSessionRefresh } from "../state/sessionRefresh";
import { STATUS_BAR_ID, type BarItemId } from "../barItems";
import { TileAgentUsage, useSessionAutoCompact } from "./TileAgentUsage";
import { TileOverflowMenu, type TileMenuEntry } from "./TileOverflowMenu";
import { MAX_TILE_ROWS, TileResizeHandles, type TileResizer } from "./TileResizeHandles";
import { useGitStatus } from "./gitStatus";
import { sendFailingChecks, useGitRemote, useSharedBranch } from "./gitRemote";
import { useTileEdges } from "./tileEdges";
import { arrangeTiles, chooseResize, screenRowTracks, sizedRowTrack, useCanvasSize, type ResizeAxis, type Span as TileSpan } from "./autoLayout";
import { setLayoutPreview } from "./layoutPreview";
import { createDragGhost, useTileDragTarget, workspaceTabAt, workspaceTabBoxes, type DragGhost, type TabBox } from "./tileDrag";
import { compactPath } from "./compactPath";
import { SessionMenu } from "../panels/SessionMenu";
import { BroadcastBar, useBroadcastPresence } from "./BroadcastBar";
import { CheckpointsButton, TileCheckpoints } from "./Checkpoints";
import { AgentSessionsHost } from "./AgentSessions";
import { DevicesHubHost } from "../hub/DevicesHubHost";
import { WorktreesButton, WorktreesHost } from "./Worktrees";
import { TILES_RENAMED_EVENT, followRenamedSessions, moveAgentToWorktree, movedTilesOf, renameSessionTile } from "../sessionActions";
import { landWorktree, useWorktreeInfo, useWorktreeTaskTitle, type LandKind, type LandResult } from "../worktreeLand";
import { installPathDrops, usePathDrag } from "../terminal/folderDrop";
import { AsciiBackdrop } from "../ui/AsciiBackdrop";
import { onTileAction, type TileActionRequest } from "./tileActions";

// Header buttons in display order, in groups split by a short divider: input
// (dictation, editor) | Git (worktrees, checkpoints) | session (move,
// duplicate) | view (maximize, hide) | close. A terminal tile has every one
// but "terminal" (the Git ones once its folder is known); a file tile has
// "terminal" (Open terminal here), move, fullscreen, hide and close.
const HEADER_ACTIONS = [
  { id: "terminal", group: "input" },
  { id: "mic", group: "input" },
  { id: "code", group: "input" },
  { id: "page", group: "input" },
  { id: "worktrees", group: "git" },
  { id: "checkpoints", group: "git" },
  { id: "move", group: "session" },
  { id: "detach", group: "session" },
  { id: "duplicate", group: "session" },
  { id: "fullscreen", group: "view" },
  { id: "hide", group: "view" },
  { id: "close", group: "close" },
] as const satisfies ReadonlyArray<{ id: string; group: string }>;

// The class of each shown header button: a divider goes before the first
// shown button of every group but the first, so hiding a group's first
// button in Settings never loses the divider.
function headerActionClasses<T extends { id: string; group: string }>(shown: readonly T[]): Array<T & { className: string }> {
  return shown.map((action, index) => ({
    ...action,
    className: `tile-action tile-action-${action.id}${index > 0 && shown[index - 1].group !== action.group ? " tile-action-group-start" : ""}`,
  }));
}
type HeaderAction = typeof HEADER_ACTIONS[number]["id"];
// What you do to a tile now and then: the first to go into its "…" menu when
// the header runs out of room, even before the device pill drops its name.
const RARE_ACTIONS: readonly HeaderAction[] = ["duplicate", "detach", "move", "hide"];

// What differs between a terminal tile and a file tile: its icon, device
// badge, own header actions, body and footer. Move, maximize and hide are
// shared (see Canvas's `tile`).
// The device badge: its OS logo and name, and how the tile relates to it
// (`title`, "Running on …" by default).
interface TileDeviceBadge { host?: string; name: string; title?: string }

interface TileParts {
  icon: ReactNode;
  device?: TileDeviceBadge;
  actions: Partial<Record<HeaderAction, ReactNode>>;
  /** The same buttons as menu items, for the ones the header may move into its "…" menu. */
  menu?: Partial<Record<HeaderAction, TileMenuEntry>>;
  bodyClass: string;
  body: ReactNode;
  footer?: ReactNode;
}

// What a narrowing header gives up: these buttons move into its "…" menu,
// least used first. Dictation, a file tile's Terminal, Worktrees and
// Checkpoints (whose panels open at their own button) and Close stay.
const OVERFLOW_ORDER = ["duplicate", "detach", "move", "hide", "fullscreen", "page", "code"] as const satisfies readonly HeaderAction[];
// Room the title keeps before anything else gives way: about a dozen
// characters, so the session stays recognizable in a narrow tile.
const TITLE_ROOM = 104;
// The device pill shrunk to its OS icon, and the frame around a shown name
// (icon, gap, padding, border), capped as .tile-device's max-width is.
const DEVICE_ICON_WIDTH = 22;
const DEVICE_FRAME = 31;
const DEVICE_MAX_WIDTH = 120;
const ACTION_WIDTH = 28; // a 24px button and the 4px gap after it (--row-gap)
const GROUP_GAP = 6; // the divider margin before each group's first button

// The buttons' width in a row, with the "…" button (in the view group) when some moved into it.
function actionsWidth(ids: readonly HeaderAction[], more: boolean): number {
  const groups = ids.map((id) => HEADER_ACTIONS.find((action) => action.id === id)?.group ?? "view");
  if (more) groups.splice(Math.max(0, groups.lastIndexOf("close")), 0, "view");
  return groups.length * ACTION_WIDTH + groups.filter((group, index) => index > 0 && group !== groups[index - 1]).length * GROUP_GAP;
}

/** What the header's left side needs besides the title, measured from the row. */
interface HeaderRoom {
  /** Width left for the title, the badges and the buttons: the row minus its padding, dot, icon, gaps and spacer. */
  room: number;
  /** The shortcut badge with its gap, 0 without one. */
  shortcut: number;
  /** The device pill with its gap, showing its name and only its icon; null without one. */
  device: { full: number; icon: number } | null;
}

interface HeaderFit { inline: HeaderAction[]; moved: HeaderAction[]; compactDevice: boolean; showShortcut: boolean }

/**
 * What the header shows at its width: every button when there is room. Then, in
 * the order things give way: the title shrinks to a readable TITLE_ROOM, the
 * rare buttons move into the "…" menu, the device pill drops its name, the
 * other buttons follow (OVERFLOW_ORDER), and last the shortcut badge goes. Close always stays, so a tile can always be closed.
 */
function fitHeader(shown: readonly HeaderAction[], movable: readonly HeaderAction[], { room, shortcut, device }: HeaderRoom): HeaderFit {
  const free = room - TITLE_ROOM;
  const moved: HeaderAction[] = [];
  const canMove = (id: HeaderAction) => movable.includes(id) && shown.includes(id) && !moved.includes(id);
  const inline = () => shown.filter((action) => !moved.includes(action));
  const fits = (badges: number) => actionsWidth(inline(), moved.length > 0) + badges <= free;
  const all = shortcut + (device?.full ?? 0);
  for (const id of RARE_ACTIONS) {
    if (fits(all)) break;
    if (canMove(id)) moved.push(id);
  }
  if (fits(all)) return { inline: inline(), moved, compactDevice: false, showShortcut: true };
  const badges = shortcut + (device?.icon ?? 0);
  for (const id of OVERFLOW_ORDER) {
    if (fits(badges)) break;
    if (canMove(id)) moved.push(id);
  }
  return { inline: inline(), moved: OVERFLOW_ORDER.filter((id) => moved.includes(id)), compactDevice: !!device, showShortcut: fits(badges) || !shortcut };
}

/** The header's measured room (see HeaderRoom); the title's and badges' own widths are left out. */
function measureHeader(element: HTMLElement): HeaderRoom {
  const style = getComputedStyle(element);
  const gap = parseFloat(style.columnGap) || 0;
  const children = [...element.children].filter((child): child is HTMLElement => child instanceof HTMLElement);
  const width = (selector: string) => element.querySelector<HTMLElement>(`:scope > ${selector}`)?.getBoundingClientRect().width ?? 0;
  const spacer = element.querySelector<HTMLElement>(":scope > .tile-head-spacer");
  const actions = element.querySelector<HTMLElement>(":scope > .tile-actions");
  // Every child but the title, the badges and the buttons keeps its own width.
  const fixed = width(".stat") + width(".tile-icon") + width(".tile-waiting") + (spacer ? parseFloat(getComputedStyle(spacer).minWidth) || 0 : 0)
    + (actions ? parseFloat(getComputedStyle(actions).marginLeft) || 0 : 0);
  const others = children.filter((child) => !child.matches(".tile-kbd, .tile-device")).length;
  const room = element.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - fixed - Math.max(0, others - 1) * gap;
  const kbd = element.querySelector<HTMLElement>(":scope > .tile-kbd");
  const name = element.querySelector<HTMLElement>(":scope > .tile-device .tile-device-name");
  return {
    room,
    shortcut: kbd ? kbd.getBoundingClientRect().width + gap : 0,
    // The name's own width even while the pill shows only its icon (scrollWidth ignores the clip).
    device: name ? { full: Math.min(DEVICE_MAX_WIDTH, Math.ceil(name.scrollWidth) + DEVICE_FRAME) + gap, icon: DEVICE_ICON_WIDTH + gap } : null,
  };
}

// The header measures itself and keeps every button that fits; the rest are
// in its "…" menu (`menu` names the buttons that can go there), so buttons
// never shrink. Only the given `actions` show.
function SessionHeader({ status, waiting, icon, title, shortcut, device, actions, menu, tileId = "", dragRegion = false, ...events }: Omit<HTMLAttributes<HTMLDivElement>, "title"> & {
  status: TileStatus;
  /** What its session has for you, unread. */
  waiting?: WaitingSession;
  /** The header is a native window's title bar (a detached session window): its free space moves the window (src/tileWindow). */
  dragRegion?: boolean;
  icon: ReactNode;
  title: ReactNode;
  shortcut?: number;
  device?: TileDeviceBadge;
  actions: Partial<Record<HeaderAction, ReactNode>>;
  menu?: Partial<Record<HeaderAction, TileMenuEntry>>;
  tileId?: string;
}) {
  // Items can be turned off in Settings; the title, Close and a file tile's
  // way to a terminal always stay.
  const hidden: readonly string[] = useStore((s) => s.hiddenBarItems);
  // A detached window's own buttons (in the detach slot) stay too.
  const shown = (id: HeaderAction | "device" | "shortcut") => id === "close" || id === "terminal" || (dragRegion && id === "detach") || !hidden.includes(`header:${id}`);
  const drag = dragRegion ? { "data-tile-window-drag": true } : {};
  const head = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<HeaderRoom | null>(null);
  // The shortcut badge's width from when it last showed, so a header that
  // hid it does not measure room for it that it then lacks.
  const shortcutWidth = useRef(0);
  // The header's room, read the same way on mount, on every resize and when
  // its badges change (rounded, so a subpixel change does not re-render the row).
  useLayoutEffect(() => {
    const element = head.current;
    if (!element) return;
    const read = () => {
      const next = measureHeader(element);
      if (next.shortcut) shortcutWidth.current = next.shortcut;
      const shortcutRoom = shortcut && shown("shortcut") ? Math.round(next.shortcut || shortcutWidth.current) : 0;
      const rounded: HeaderRoom = { room: Math.round(next.room), shortcut: shortcutRoom, device: next.device && { full: Math.round(next.device.full), icon: Math.round(next.device.icon) } };
      setRoom((current) => (current && current.room === rounded.room && current.shortcut === rounded.shortcut && current.device?.full === rounded.device?.full && current.device?.icon === rounded.device?.icon ? current : rounded));
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [device?.name, shortcut, waiting?.kind]);
  const present = HEADER_ACTIONS.filter(({ id }) => shown(id) && actions[id] !== undefined).map(({ id }) => id);
  // Only buttons with a menu entry can move (a detached window's own buttons cannot).
  const movable = HEADER_ACTIONS.filter(({ id }) => menu?.[id] !== undefined).map(({ id }) => id);
  const { inline, moved, compactDevice, showShortcut } = room ? fitHeader(present, movable, room) : { inline: present, moved: [], compactDevice: false, showShortcut: true };
  const entries = moved.flatMap((id) => (menu?.[id] ? [menu[id]] : []));
  return <div className="tile-head" ref={head} {...events} {...drag}>
    <span className={`stat stat-${waiting?.kind ?? status}`} title={waiting ? undefined : status} />
    <span className="tile-icon">{icon}</span>
    {title}
    {waiting ? <TileWaiting waiting={waiting} /> : null}
    {shortcut && shown("shortcut") && showShortcut ? <kbd className="kbd tile-kbd" title="Activate">{tileBadge(shortcut)}</kbd> : null}
    {device && shown("device") ? <span className={`tile-device${compactDevice ? " is-compact" : ""}`} title={device.title ?? `Running on ${device.name}`}>
      <DeviceIcon host={device.host} size={11} /><span className="tile-device-name">{device.name}</span>
    </span> : null}
    <div className="tile-head-spacer" {...drag} />
    <div className="tile-actions">
      {headerActionClasses([
          ...HEADER_ACTIONS.filter(({ id }) => inline.includes(id) && id !== "close"),
          ...(entries.length ? [{ id: "more", group: "view" } as const] : []),
          ...HEADER_ACTIONS.filter(({ id }) => id === "close" && inline.includes(id)),
        ]).map(({ id, className }) => <span key={id} className={className}>
          {id === "more" ? <TileOverflowMenu tileId={tileId} entries={entries} /> : actions[id]}
        </span>)}
    </div>
  </div>;
}

// "16:33" for a session started today, "16:33 06 Nov" otherwise.
function startedLabel(createdAt: number): string {
  const date = new Date(createdAt);
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${time} ${pad(date.getDate())} ${date.toLocaleString(undefined, { month: "short" })}`;
}

function gitTitle(git: GitFolderStatus): string {
  const parts = [git.detached ? `Detached at ${git.branch}` : `Branch ${git.branch}`, git.dirty ? editsSentence(git.edits) : "clean"];
  if (git.ahead !== null && git.behind !== null) parts.push(`${git.ahead} to push, ${git.behind} to pull`);
  return parts.join(" · ");
}

const CHECKS: Record<"passing" | "failing" | "pending", { icon: LucideIcon; label: string }> = {
  passing: { icon: CircleCheck, label: "checks passing" },
  failing: { icon: CircleX, label: "checks failing" },
  pending: { icon: CircleDashed, label: "checks running" },
};

// The footer's Git item: the branch with commits to push (↑) and pull (↓),
// its pull request and checks when gh knows them, and a warning when another
// tile's agent works on the same branch of the same checkout (a click on it
// offers to start this tile's agent in its own worktree). Uncommitted changes
// are counted beside it, and a click opens them in the tile's editor; the
// branch opens its pull request, or the branch page, in the browser. Failing checks get a button
// that sends their logs to the tile's agent (disabled without one).
function FooterGit({ git, remote, shared, onReview, onIsolate, isolating, onSendChecks, sendingChecks }: {
  git: GitFolderStatus; remote: GitRemoteInfo | null | undefined; shared: string[]; onReview: () => void;
  onIsolate?: () => void; isolating: boolean; onSendChecks?: () => void; sendingChecks: boolean;
}) {
  const pr = remote?.pr && remote.pr.state !== "CLOSED" ? remote.pr : null;
  const target = pr?.url ?? remote?.web ?? null;
  const check = pr && pr.state === "OPEN" && pr.checks !== "none" ? CHECKS[pr.checks] : null;
  // Commits still to push are not in what GitHub calls ready.
  const merge = pr?.merge === "ready" && git.ahead ? null : pr?.merge ?? null;
  const mergeWord = merge === "ready" ? "Ready to merge" : merge === "conflicts" ? "Conflicts" : null;
  const PrIcon = pr?.state === "MERGED" ? GitMerge : pr?.draft ? GitPullRequestDraft : GitPullRequest;
  const prLabel = pr ? `Pull request #${pr.number}${pr.state === "MERGED" ? " · merged" : pr.draft ? " · draft" : ""}${check ? ` · ${check.label}` : ""}${mergeWord ? ` · ${mergeWord.toLowerCase()}` : ""}` : "";
  const title = [gitTitle(git), prLabel, target ? (pr ? "Click to open the pull request" : "Click to open the branch in the browser") : ""].filter(Boolean).join("\n");
  const stop = (event: { stopPropagation(): void }) => event.stopPropagation();
  return <span className="tile-strip-git">
    <span className="tile-strip-git-icon"><GitBranch size={11} aria-hidden="true" /></span>
    <button type="button" className="tile-strip-branch-btn" title={title} disabled={!target} onMouseDown={stop} onClick={() => { if (target) openWebPage(target); }}>
      <code className="tile-strip-branch">{git.branch}</code>
      {git.ahead ? <span className="tile-strip-ab" aria-label={`${git.ahead} to push`}><ArrowUp size={9} strokeWidth={2.4} aria-hidden="true" />{git.ahead}</span> : null}
      {git.behind ? <span className="tile-strip-ab" aria-label={`${git.behind} to pull`}><ArrowDown size={9} strokeWidth={2.4} aria-hidden="true" />{git.behind}</span> : null}
      {pr ? <span className={`tile-strip-pr ${pr.state === "MERGED" ? "is-merged" : ""}`} aria-label={prLabel}>
        <PrIcon size={10} aria-hidden="true" />{pr.number}
        {check ? <check.icon size={10} className={`tile-strip-check is-${pr.checks}`} aria-hidden="true" /> : null}
        {mergeWord ? <span className={`tile-strip-merge is-${merge}`}>{mergeWord}</span> : null}
      </span> : null}
    </button>
    {git.dirty ? <button type="button" className="tile-strip-review" title={`Review the changes\n${editsSentence(git.edits)}`} aria-label={`Review the changes: ${editsSentence(git.edits)}`} onMouseDown={stop} onClick={onReview}>
      <FileDiff size={11} aria-hidden="true" /><EditsCount edits={git.edits} />
    </button> : null}
    {pr && check && pr.checks === "failing" ? <button type="button" className="tile-strip-ci-send" aria-label="Send failing checks to agent"
      title={onSendChecks ? "Send failing checks to agent\nSaves the failed CI logs to a file and asks this tile's agent to fix them" : "Send failing checks to agent\nNo agent running in this tile"}
      disabled={!onSendChecks || sendingChecks} aria-busy={sendingChecks || undefined} onMouseDown={stop} onClick={onSendChecks}>
      {sendingChecks ? <Loader2 size={11} className="async-spinner" aria-hidden="true" /> : <Send size={10} aria-hidden="true" />}
    </button> : null}
    {shared.length ? <button type="button" className="tile-strip-shared" aria-label="Another agent is on this branch. Move this session to its own worktree"
      title={`Also on ${git.branch}: ${shared.join(", ")}.\nTwo agents on one branch can overwrite each other's work. Click to start this tile's agent in its own worktree; this session keeps running.`}
      disabled={!onIsolate || isolating} aria-busy={isolating || undefined} onMouseDown={stop} onClick={onIsolate}>
      {isolating ? <Loader2 size={11} className="async-spinner" aria-hidden="true" /> : <TriangleAlert size={11} aria-hidden="true" />}
    </button> : null}
  </span>;
}

// Footer actions for a tile working in a linked worktree (not the main
// checkout): open a pull request while it has none, and merge it into the
// base in the main checkout. Both take the shared landing path: a task's
// worktree opens that task's land checks, any other passes the generic
// checks (agent idle, no approval waiting, nothing uncommitted) first.
// Success shows in place, as the folder's Copied does: the button turns into
// a check for a moment, and a new pull request appears in the branch chip.
// Only a failure opens a dialog.
const LANDED_MS = 1400;
function FooterWorktree({ host, path, git, hasPullRequest }: { host: string; path: string; git: GitFolderStatus; hasPullRequest: boolean }) {
  const info = useWorktreeInfo(host, path, git.detached ? undefined : git.branch);
  const task = useWorktreeTaskTitle(host, path);
  const [busy, setBusy] = useState<LandKind | null>(null);
  const [landed, setLanded] = useState<LandKind | null>(null);
  const [failure, setFailure] = useState<{ kind: LandKind; outcome: LandResult } | null>(null);
  useEffect(() => {
    if (!landed) return;
    const timer = setTimeout(() => setLanded(null), LANDED_MS);
    return () => clearTimeout(timer);
  }, [landed]);
  if (!info?.linked || !info.branch || info.branch !== git.branch) return null;
  const { branch, base } = info;
  const start = (kind: LandKind) => {
    if (busy) return;
    setBusy(kind);
    setLanded(null);
    void landWorktree({ kind, host, path, branch, base }, { interactive: true })
      .then((outcome) => {
        if (!outcome) return;
        if (outcome.failed) setFailure({ kind, outcome });
        else setLanded(kind);
      })
      .finally(() => setBusy(null));
  };
  const stop = (event: { stopPropagation(): void }) => event.stopPropagation();
  const icon = (kind: LandKind, Icon: LucideIcon) => busy === kind ? <Loader2 size={11} className="async-spinner" aria-hidden="true" />
    : landed === kind ? <CircleCheck size={11} className="tile-strip-check is-passing" aria-hidden="true" />
      : <Icon size={11} aria-hidden="true" />;
  // A task's worktree lands from its task, behind the task's own checks.
  const viaTask = task ? `\nPart of the task "${task}": opens its land checks` : "";
  const prLabel = landed === "pr" ? "Pull request opened" : "Open pull request";
  const mergeLabel = landed === "merge" ? `Merged into ${base}` : `Merge into ${base}`;
  const url = failure?.outcome.url;
  return <span className="tile-strip-wt">
    {hasPullRequest ? null : <button type="button" className="tile-strip-wt-action" aria-label={prLabel} disabled={busy !== null} aria-busy={busy === "pr" || undefined}
      title={`${prLabel}${viaTask || `\nPushes ${branch} and runs gh pr create --fill`}`} onMouseDown={stop} onClick={() => start("pr")}>
      {icon("pr", GitPullRequestCreateArrow)}
    </button>}
    {base ? <button type="button" className="tile-strip-wt-action" aria-label={mergeLabel} disabled={(git.dirty && !task) || busy !== null} aria-busy={busy === "merge" || undefined}
      title={viaTask ? `${mergeLabel}${viaTask}` : git.dirty ? `${mergeLabel}\nCommit or discard this worktree's changes first` : `${mergeLabel}\nMerges ${branch} in the main checkout after a confirmation`}
      onMouseDown={stop} onClick={() => start("merge")}>
      {icon("merge", GitMerge)}
    </button> : null}
    <Modal open={failure !== null} onClose={() => setFailure(null)} title={failure?.kind === "merge" ? "Merge worktree" : "Pull request"} size="sm">
      <p role="alert" className="tile-strip-wt-result">
        {failure?.outcome.text}
        {url ? <>{" "}<button type="button" className="wt-link" onClick={() => openWebPage(url)}>{url}</button></> : null}
      </p>
      {failure?.outcome.conflict ? <div className="modal-actions">
        <ResolveConflictsButton conflict={failure.outcome.conflict} onResult={(outcome) => setFailure({ kind: "merge", outcome })} />
      </div> : null}
    </Modal>
  </span>;
}

// The footer folder: shortened ("~/…/parent/folder"), full path on hover, and
// a click (or Enter/Space) copies the full path, confirmed in place.
function FooterPath({ path }: { path: string }) {
  const [copied, setCopied] = useState<"done" | "failed" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 1400);
    return () => clearTimeout(timer);
  }, [copied]);
  return <button
    type="button"
    className={`tile-strip-path ${copied ? "is-copied" : ""}`}
    title={`${path}\nClick to copy`}
    aria-label={`Copy folder path ${path}`}
    onMouseDown={(event) => event.stopPropagation()}
    onClick={() => void copyToClipboard(path).then((ok) => setCopied(ok ? "done" : "failed"))}
  >
    <span aria-live="polite">{copied === "done" ? "Copied" : copied === "failed" ? "Copy failed" : compactPath(path)}</span>
  </button>;
}

// One-line footer carrying what tmux's status line used to show. Left: what is
// running now (command, agent and mode), the tmux session and its Git branch;
// right: the folder and when the session started. Every value comes from live
// data; missing ones are omitted. Git is polled while the tile is visible, and
// at a slow background rate while a hidden tile runs an agent, so its branch
// claim still reaches the shared-branch warning of tiles in other workspaces.
function TileStatusStrip({ tileId, session, window: windowIndex, host, gitHost, visible, path, createdAt, workspaceId, workspace }: {
  tileId: string; session: string; window?: number; host?: string; gitHost: string; visible: boolean; path?: string; createdAt?: number | null;
  workspaceId: string; workspace: string;
}) {
  const activity = useSessionActivity(session, windowIndex, host);
  // Only tiles running a coding agent claim their branch; a plain shell in
  // the same folder is not a conflict.
  const runningAgent = activityAgent(activity);
  const git = useGitStatus(gitHost, path, visible ? "visible" : runningAgent ? "background" : "off");
  const branch = git && !git.detached ? git.branch : undefined;
  const remote = useGitRemote(gitHost, path, branch, visible);
  const label = windowIndex === undefined ? session : `${session}:${windowIndex}`;
  const shared = useSharedBranch(tileId, runningAgent && branch && path ? { host: gitHost, path, branch, label, workspaceId, workspace } : null);
  const [isolating, setIsolating] = useState(false);
  const [isolateError, setIsolateError] = useState<string | null>(null);
  const isolate = runningAgent && path ? () => {
    if (isolating) return;
    setIsolating(true);
    setIsolateError(null);
    moveAgentToWorktree({ tileId, session, host, cwd: path, provider: runningAgent })
      .catch((error: unknown) => setIsolateError(error instanceof Error ? error.message : "Could not start the worktree session."))
      .finally(() => setIsolating(false));
  } : undefined;
  const [sendingChecks, setSendingChecks] = useState(false);
  const [checksError, setChecksError] = useState<string | null>(null);
  const sendChecks = runningAgent && path ? () => {
    if (sendingChecks) return;
    setSendingChecks(true);
    setChecksError(null);
    sendFailingChecks(tileId, gitHost, path)
      .catch((error: unknown) => setChecksError(error instanceof Error ? error.message : "Could not send the failing checks."))
      .finally(() => setSendingChecks(false));
  } : undefined;
  // Status bar items can be turned off in Settings > Appearance.
  const hiddenBarItems = useStore((s) => s.hiddenBarItems);
  const shown = (id: BarItemId) => !hiddenBarItems.includes(id);
  const ports = useSessionPorts(gitHost, session, visible && shown("status:ports") ? "shown" : "off");
  // Auto compact on one of its agents reads the session even with both items hidden.
  const autoCompact = useSessionAutoCompact(gitHost, session);
  return <div className="tile-strip">
    {shown("status:session") ? <span className="tile-strip-target" title="tmux session">{windowIndex === undefined ? session : `${session}:${windowIndex}`}</span> : null}
    {git && shown("status:git") ? <FooterGit git={git} remote={remote} shared={shared} onReview={() => { if (path) useStore.getState().openTileChanges(tileId, path); }} onIsolate={isolate} isolating={isolating}
      onSendChecks={sendChecks} sendingChecks={sendingChecks} /> : null}
    {git && path && shown("status:worktree") ? <FooterWorktree host={gitHost} path={path} git={git} hasPullRequest={!!remote?.pr && remote.pr.state !== "CLOSED"} /> : null}
    {ports.length ? <FooterPorts tileId={tileId} host={gitHost} session={session} ports={ports} /> : null}
    {/* Usage is read on the device the session runs on: this one, or gitHost's through its agent. */}
    {shown("status:usage") || shown("status:account") || autoCompact ? <TileAgentUsage tileId={tileId} session={session} window={windowIndex} host={gitHost} visible={visible}
      showUsage={shown("status:usage")} showAccount={shown("status:account")} /> : null}
    {path && shown("status:path") ? <FooterPath path={path} /> : null}
    {createdAt && shown("status:started") ? <time className="tile-strip-time" dateTime={new Date(createdAt).toISOString()} title={`Session started ${new Date(createdAt).toLocaleString()}`}>
      started {startedLabel(createdAt)}
    </time> : null}
    <Modal open={isolateError !== null} onClose={() => setIsolateError(null)} title="Move to a worktree" size="sm">
      <p role="alert">{isolateError}</p>
    </Modal>
    <Modal open={checksError !== null} onClose={() => setChecksError(null)} title="Send failing checks" size="sm">
      <p role="alert">{checksError}</p>
    </Modal>
  </div>;
}

// A tile dragged by its header from slot `from` of the visible order, shown at slot `to`.
interface TileDrag { id: string; from: number; to: number }
// Layout boxes of the visible tiles when the drag started, relative to the
// grid; the pointer picks a slot from these, so the reflowing preview never
// moves the target out from under it.
type Slot = { left: number; top: number; right: number; bottom: number };

// Terminates what a tile shows. A window tile looks up the window at its
// index right before, and ends it by id only when it is the window the tile
// was opened on (see windowIdentity.ts); a stored id is never trusted on its
// own, since a replaced terminal server reuses ids for other windows.
// "already-closed" when no window holds the index and nothing was terminated.
async function terminateTile(tile: Session, host: string): Promise<KillOutcome> {
  const session = tile.session ?? tile.name;
  if (tile.window === undefined) return killSession(session, undefined, host);
  const current = (await locateWindows(host)).find(window => window.session === session && window.window === tile.window);
  const target = terminateTarget(tile, current);
  if (target.kind === "gone") return "already-closed";
  if (target.kind === "moved") throw new Error("Another window has taken this window's place in the session, so nothing was terminated.");
  return killSession(session, tile.window, host, target.windowId);
}

function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

function tileSlots(grid: HTMLElement, ids: readonly string[]): Slot[] {
  return ids.map((id) => {
    const tile = grid.querySelector<HTMLElement>(`:scope > [data-tile-id="${CSS.escape(id)}"]`);
    if (!tile) return { left: 0, top: 0, right: 0, bottom: 0 };
    const left = tile.offsetLeft - (tile.offsetParent === grid ? 0 : grid.offsetLeft);
    const top = tile.offsetTop - (tile.offsetParent === grid ? 0 : grid.offsetTop);
    return { left, top, right: left + tile.offsetWidth, bottom: top + tile.offsetHeight };
  });
}

// The slot under a grid point; past the last tile counts as the last slot,
// and the gaps between tiles keep the current choice (null).
function slotAt(slots: readonly Slot[], x: number, y: number): number | null {
  const hit = slots.findIndex((slot) => x >= slot.left && x < slot.right && y >= slot.top && y < slot.bottom);
  if (hit >= 0) return hit;
  const last = slots.at(-1);
  if (last && (y >= last.bottom || (y >= last.top && x >= last.right))) return slots.length - 1;
  return null;
}

const ARROW_STEPS: Record<string, readonly [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
// Pixels from the canvas edge where a drag starts scrolling, and the top speed.
const AUTO_SCROLL_EDGE = 56;
const AUTO_SCROLL_SPEED = 18;
// Pixels a pressed header moves before it becomes a drag (less is a click).
const TILE_DRAG_THRESHOLD = 5;
// Tiles glide to new places on one spring (transform only, never their size).
const TILE_SPRING = { type: "spring", stiffness: 420, damping: 38, mass: 0.9 } as const;

function canvasBox(): CSSProperties {
  const rect = document.querySelector(".canvas")?.getBoundingClientRect();
  return rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : { inset: 0 };
}

// Esc restores a maximized tile only when nothing else owns the key: a
// terminal, an editor, a text field, an open dialog or an open menu.
function escapeIsFree(event: KeyboardEvent): boolean {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(".xterm, .cm-editor, input, textarea, select, [contenteditable='true'], [role='dialog'], [role='alertdialog'], [role='menu']")) return false;
  // Dropdown panels stay mounted while closed, so only a rendered menu counts.
  return !document.querySelector(".pzza-portal:not([hidden])") && ![...document.querySelectorAll(".menu")].some((menu) => menu.getClientRects().length > 0);
}

// Uniform N-column grid, filtered to the active workspace. One tile can be
// maximized (animated). Tiles reorder by dragging their header onto another
// tile, or move to a workspace by dragging onto a top-bar tab.
/**
 * A detached session window shows the grid with only its own tile, always
 * maximized: same header, body and footer as in the grid, with the window's
 * own buttons (Reattach) in place of detach, maximize and hide, and the header
 * dragging the native window.
 */
export interface CanvasWindowTile { tileId: string; actions: ReactNode }

export function Canvas({ windowTile }: { windowTile?: CanvasWindowTile }) {
  const storeTiles = useStore((s) => s.tiles);
  const windowTileId = windowTile?.tileId;
  const tiles = useMemo(() => (windowTileId === undefined ? storeTiles : storeTiles.filter((t) => t.id === windowTileId)), [storeTiles, windowTileId]);
  const allSessions = useStore((s) => s.allSessions);
  const sessionPaths = useSessionFolders();
  const workspaceColumns = useStore((s) => s.workspaceColumns);
  const defaultColumns = useStore((s) => s.defaultColumns);
  const activeId = useStore((s) => s.activeId);
  const closeTile = useStore((s) => s.closeTile);
  const convertingFiles = useFileTileConversions((s) => s.converting);
  const connection = useStore((s) => s.connection);
  // Local terminals step aside while their tmux server restarts or lost
  // sessions are restored, then attach again (a new key per refresh). At
  // launch they wait for the check for lost sessions, so attaching cannot
  // create empty sessions under their names first.
  const refreshingLocal = useSessionRefresh((s) => s.running);
  const restoringLocal = useSessionRefresh((s) => s.restoring);
  const launchCheckLocal = useSessionRefresh((s) => s.pending);
  const localGeneration = useSessionRefresh((s) => s.generation);
  // A refresh in place works on chosen sessions only; the others stay attached.
  const refreshingSessions = useSessionRefresh((s) => s.sessions);
  const sessionWs = useStore((s) => s.sessionWs);
  const activeWorkspaceId = useStore((s) => s.activeWorkspaceId);
  const defaultWorkspaceId = useStore((s) => s.defaultWorkspaceId);
  const workspaces = useStore((s) => s.workspaces);
  // What decides each tile's workspace (see tileWorkspaceId).
  const assignment = useMemo(() => ({ workspaces, sessionWs, defaultWorkspaceId }), [workspaces, sessionWs, defaultWorkspaceId]);
  const statusBarShown = useStore((s) => !s.hiddenBarItems.includes(STATUS_BAR_ID));
  const hiddenTiles = useStore((s) => s.hiddenTiles);
  // Tiles in their own window (src/tileWindows.ts) leave the grid but stay
  // mounted, hidden, so their terminal hands tmux over to the window.
  const detachedTiles = useStore((s) => s.detachedTiles);
  const detachTile = useStore((s) => s.detachTile);
  const hideTile = useStore((s) => s.hideTile);
  const tileSpan = useStore((s) => s.tileSpan);
  const setTileSpan = useStore((s) => s.setTileSpan);
  const clearTileSpan = useStore((s) => s.clearTileSpan);
  const tileTitles = useStore((s) => s.tileTitles);
  const renameTile = useStore((s) => s.renameTile);
  const devices = useStore((s) => s.devices);
  const tileCode = useStore((s) => s.tileCode);
  const toggleTileCode = useStore((s) => s.toggleTileCode);
  const setTileCodeRoot = useStore((s) => s.setTileCodeRoot);
  const recordingTileId = useDictation((state) => state.recording?.tileId);
  // A tile with unread notifications says so in its header. Viewing the tile marks them read, which also clears the workspace tab
  // dot when no other unread remains there.
  const notices = useNotifications((s) => s.items);
  const waitingByTile = useMemo(() => new Map(waitingSessions(notices).map((waiting) => [waiting.tileId, waiting])), [notices]);
  const activateTile = useCallback((id: string) => {
    closeHubs();
    useStore.getState().setActive(id);
    useNotifications.getState().readTile(id);
  }, []);
  useEffect(() => {
    if (activeId) useNotifications.getState().readTile(activeId);
  }, [activeId]);
  useEffect(() => {
    if (!recordingTileId) return;
    const source = tiles.find((entry) => entry.id === recordingTileId);
    // Dictation into something that is not a tile (the broadcast composer, Quick
    // Chat) is that surface's own; a closed tile already cancels it by
    // unregistering its target.
    if (!source) return;
    if (activeId !== recordingTileId || hiddenTiles.includes(recordingTileId) ||
        !tileInWorkspace(assignment, activeWorkspaceId, source)) {
      void useDictation.getState().cancel();
    }
  }, [recordingTileId, activeId, hiddenTiles, activeWorkspaceId, assignment, tiles]);

  // Columns are per-workspace; the active workspace decides the grid.
  const columns = workspaceColumns[activeWorkspaceId] ?? defaultColumns;

  // A tile's badge names the device it actually runs on.
  const tileDevice = (host?: string): string => deviceNameFor(devices, host);

  const [closing, setClosing] = useState<string | null>(null);
  const [terminating, setTerminating] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [duplicating, setDuplicating] = useState<string | null>(null);
  const showDuplicateSpinner = useDelayedLoading(duplicating !== null);
  const duplicationPending = useRef(false);
  // Spacing 0: tiles drop their borders where they meet the window edges.
  const gridRef = useRef<HTMLDivElement>(null);
  const tight = useStore((s) => s.spacing === 0);
  useTileEdges(gridRef, tight);
  const [duplicateError, setDuplicateError] = useState<string | null>(null);
  // "Move or hand over" popup, opened from a tile's toolbar button.
  const assignSession = useStore((s) => s.assignSession);
  const [moveFor, setMoveFor] = useState<{ id: string; x: number; y: number } | null>(null);
  // "Hand over session" dialog, opened from the same popup: a device, or
  // "Agent or account" (no device: the tile's own one).
  const [moveDevice, setMoveDevice] = useState<{ tileId: string; deviceId?: string } | null>(null);
  // Re-render once the full icon set loads, so custom workspace icons show.
  useWorkspaceIconSet();
  const closeTileMenus = useCallback(() => setMoveFor(null), []);
  const tileMenuOpen = moveFor !== null;
  useExclusiveMenu("tile-menu", tileMenuOpen, closeTileMenus);
  const moveMenu = useRef<HTMLDivElement>(null);
  useMenuFocus(tileMenuOpen, moveMenu);
  useEffect(() => {
    if (!tileMenuOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") closeTileMenus(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tileMenuOpen, closeTileMenus]);

  // Only a failure shows on the dot (output activity does not), so the
  // active/idle flips of every output burst are folded to "idle" here and
  // never re-render the grid.
  const idleShade = useStore((state) => state.idleShade);
  const pendingPermissions = usePermissionPrompts((state) => state.pending);
  const [statuses, setStatuses] = useState<Record<string, TileStatus>>({});
  const shownStatuses = useRef(statuses);
  const setStatus = useCallback((id: string, s: TileStatus) => {
    const shown: TileStatus = s === "failed" ? "failed" : "idle";
    if ((shownStatuses.current[id] ?? "idle") === shown) return;
    shownStatuses.current = { ...shownStatuses.current, [id]: shown };
    setStatuses(shownStatuses.current);
  }, []);

  // The title being edited: what it showed when editing began, and whether
  // the device is renaming it right now.
  const [renaming, setRenaming] = useState<{ id: string; val: string; initial: string; pending?: boolean } | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  // Set once Enter, Escape or a blur decided the edit: the blur that follows
  // Enter or Escape (the input going away) must not apply it again.
  const renameSettled = useRef(false);
  // A header drag previews the drop: the dragged tile moves to slot `to` of
  // the visible order and the rest reflow around it until the drop commits.
  const [drag, setDrag] = useState<TileDrag | null>(null);
  const dragRef = useRef<TileDrag | null>(null);
  const updateDrag = useCallback((next: TileDrag | null) => {
    dragRef.current = next;
    setDrag((current) => (current?.id === next?.id && current?.to === next?.to ? current : next));
  }, []);
  const dragId = drag?.id ?? null;

  const gridState = { ...assignment, devices, hiddenTiles, detachedTiles };
  const wsTiles = windowTileId !== undefined ? tiles : tiles.filter((t) => inGrid(gridState, activeWorkspaceId, t));

  // One maximized tile fills the canvas; the rest stay mounted but hidden.
  // Every workspace (and All) keeps its own, so switching away and back finds
  // it as it was left; a tile that does not show here cannot fill it.
  const savedFull = useStore((s) => s.fullTiles[s.activeWorkspaceId]);
  const setFullTile = useStore((s) => s.setFullTile);
  const fullId = windowTileId === undefined && savedFull !== undefined && wsTiles.some((t) => t.id === savedFull) ? savedFull : null;
  const setFullId = useCallback((id: string | null) => setFullTile(useStore.getState().activeWorkspaceId, id), [setFullTile]);
  useEffect(() => {
    // Programmatic tile focus must reveal the target even if another tile was
    // maximized locally in the canvas. (A switch to a workspace with a
    // maximized tile makes that tile the active one, see setWorkspace.)
    if (activeId && fullId && activeId !== fullId) setFullId(null);
  }, [activeId, fullId, setFullId]);

  // The grid runs at half resolution: every column unit is at least two CSS
  // grid tracks and every row unit two row tracks, so a tile can span half a
  // column or half a row. Saved spans stay in column/row units (0.5 steps).
  // Without saved spans the arrangement picks the columns (Auto) and shares
  // each row evenly; see autoLayout. A drag preview arranges the previewed
  // order, so the tiles show where the dragged one will land.
  const spacing = useStore((s) => s.spacing);
  const canvasSize = useCanvasSize(gridRef, wsTiles.length, Math.max(0, spacing), true);
  const previewTiles = drag && drag.to !== drag.from && wsTiles[drag.from]?.id === drag.id && drag.to < wsTiles.length ? moveItem(wsTiles, drag.from, drag.to) : wsTiles;
  // Sizes are kept per workspace: one set in All never sizes the tile in its own workspace.
  const arrangement = arrangeTiles({ ids: previewTiles.map((entry) => entry.id), saved: workspaceSpans(tileSpan, activeWorkspaceId), setting: columns, size: canvasSize, maxRows: MAX_TILE_ROWS });
  const { tracks } = arrangement;
  const columnTracks = tracks / arrangement.columns;

  const pointerIntent = useRef<{ id: string; pointer: number; x: number; y: number; started: number; cancelled: boolean } | null>(null);
  const showTile = useCallback((id: string) => { if (!fullId) scrollToTile(id); }, [fullId]);
  useEffect(() => {
    const move = (event: PointerEvent) => {
      const intent = pointerIntent.current;
      if (intent && event.pointerId === intent.pointer && Math.hypot(event.clientX - intent.x, event.clientY - intent.y) > 6) intent.cancelled = true;
    };
    const cancel = () => { if (pointerIntent.current) pointerIntent.current.cancelled = true; };
    const release = (event: PointerEvent) => {
      const intent = pointerIntent.current;
      if (!intent || event.pointerId !== intent.pointer) return;
      pointerIntent.current = null;
      const target = event.target instanceof Element ? event.target.closest("[data-tile-id]") : null;
      if (!intent.cancelled && performance.now() - intent.started < 250 &&
          target?.getAttribute("data-tile-id") === intent.id && useStore.getState().activeId === intent.id) {
        showTile(intent.id);
      }
    };
    const abandon = () => { pointerIntent.current = null; };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", abandon, true);
    window.addEventListener("dragstart", cancel, true);
    window.addEventListener("wheel", cancel, true);
    window.addEventListener("blur", abandon);
    return () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", abandon, true);
      window.removeEventListener("dragstart", cancel, true);
      window.removeEventListener("wheel", cancel, true);
      window.removeEventListener("blur", abandon);
    };
  }, [showTile]);

  // Cmd + number (Ctrl + number off macOS) activates the Nth visible tile. Read the current order from a
  // ref so the handler stays valid as tiles come and go.
  const wsTilesRef = useRef(wsTiles);
  useEffect(() => {
    wsTilesRef.current = wsTiles;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isTileModifier(e) || e.isComposing) return;
      const n = digitFromCode(e.code);
      if (n === null || n < 1) return;
      const t = wsTilesRef.current[n - 1];
      if (!t) return;
      e.preventDefault();
      e.stopPropagation();
      pointerIntent.current = null;
      activateTile(t.id);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [activateTile]);

  useTilePartShortcut(gridRef);

  // Cmd+J (Ctrl+J elsewhere) jumps to the next tile waiting on you: one with
  // an unread terminal notification, after the active tile in tile order and
  // wrapping around, across workspaces. With nothing waiting the key passes
  // through untouched (Ctrl+J is a newline in a terminal).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const modifier = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!modifier || e.altKey || e.shiftKey || e.code !== "KeyJ" || e.isComposing) return;
      const state = useStore.getState();
      const waiting = new Set<string>();
      for (const item of useNotifications.getState().items) {
        if (!item.read && item.category === "terminal" && item.target?.tileId) waiting.add(item.target.tileId);
      }
      const candidates = state.tiles.filter((tile) => waiting.has(tile.id) && !(isSessionTile(tile) && tile.host && deviceForHost(state.devices, tile.host)?.disabled));
      if (!candidates.length) return;
      e.preventDefault();
      e.stopPropagation();
      const from = state.tiles.findIndex((tile) => tile.id === state.activeId);
      const next = candidates.find((tile) => state.tiles.indexOf(tile) > from) ?? candidates[0];
      if (!tileInWorkspace(state, state.activeWorkspaceId, next)) state.setWorkspace(tileWorkspaceId(state, next));
      state.unhideTile(next.id);
      pointerIntent.current = null;
      activateTile(next.id);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [activateTile]);

  // Header drags run on pointer events (see tileDrag.ts): past a few pixels
  // the header is captured, a copy of it follows the pointer (transform only)
  // and once per frame the pointer picks a slot of the layout as it was when
  // the drag started, from boxes measured then. Only a new slot re-renders
  // the grid to preview the move; terminals hold their size until the drag
  // ends (layoutPreview). Releasing over the canvas commits the order,
  // releasing over a workspace tab offers the move there, and Esc, a lost
  // pointer or a release anywhere else ends it without moving. Near the
  // canvas top or bottom the canvas scrolls.
  const dragSlots = useRef<Slot[]>([]);
  const endTileDrag = useRef<(() => void) | null>(null);
  const startTileDrag = useCallback((event: ReactPointerEvent<HTMLElement>, tileId: string) => {
    if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || !event.isPrimary) return;
    // Controls and the title field keep their own clicks.
    if (event.target instanceof Element && event.target.closest("button, input, select, textarea, a, [contenteditable='true']")) return;
    endTileDrag.current?.();
    const header = event.currentTarget;
    const grid = gridRef.current;
    const canvas = grid?.parentElement;
    if (!grid || !canvas) return;
    const pointerId = event.pointerId;
    const origin = { x: event.clientX, y: event.clientY };
    let pointer = origin;
    let started = false;
    let frame = 0;
    let ghost: DragGhost | null = null;
    // Measured once when the drag starts (and on a window resize); the
    // canvas scroll offset is followed from scroll events, so a frame reads
    // no layout unless it scrolls the canvas.
    let canvasBox = new DOMRect();
    let gridBox = new DOMRect();
    let tabBoxes: TabBox[] = [];
    let scrollStart = 0;
    let scrollTop = 0;
    const measure = () => {
      canvasBox = canvas.getBoundingClientRect();
      gridBox = grid.getBoundingClientRect();
      tabBoxes = workspaceTabBoxes();
      scrollStart = scrollTop = canvas.scrollTop;
    };
    const onScroll = () => { scrollTop = canvas.scrollTop; };
    const insideCanvas = () => pointer.x >= canvasBox.left && pointer.x <= canvasBox.right && pointer.y >= canvasBox.top && pointer.y <= canvasBox.bottom;
    // Past the window's own edges (the pointer is captured, so it still reports there).
    const outsideWindow = () => pointer.x < 0 || pointer.y < 0 || pointer.x >= window.innerWidth || pointer.y >= window.innerHeight;
    const setOverWorkspace = (id: string | null) => {
      if (useTileDragTarget.getState().overWorkspace !== id) useTileDragTarget.setState({ overWorkspace: id });
    };
    const speed = (depth: number) => Math.ceil(AUTO_SCROLL_SPEED * Math.min(1, depth / AUTO_SCROLL_EDGE));
    // One pass per frame: move the ghost, pick the slot or workspace tab
    // under the pointer, and scroll at the canvas edges (which keeps the
    // frames coming while the pointer rests there).
    const step = () => {
      frame = 0;
      const current = dragRef.current;
      if (!started || !current) return;
      ghost?.move(pointer.x, pointer.y);
      // Past the window's edge the ghost is out of sight: a hint says what a release does.
      if (HAS_TAURI) document.documentElement.classList.toggle("is-tile-detaching", outsideWindow());
      if (!insideCanvas()) {
        // Over a workspace tab or the top bar: the grid shows its real order.
        if (current.to !== current.from) updateDrag({ ...current, to: current.from });
        setOverWorkspace(workspaceTabAt(tabBoxes, pointer.x, pointer.y));
        return;
      }
      setOverWorkspace(null);
      const slot = slotAt(dragSlots.current, pointer.x - gridBox.left, pointer.y - gridBox.top + scrollTop - scrollStart);
      if (slot !== null && slot !== current.to) updateDrag({ ...current, to: slot });
      const up = canvasBox.top + AUTO_SCROLL_EDGE - pointer.y;
      const down = pointer.y - (canvasBox.bottom - AUTO_SCROLL_EDGE);
      if (up <= 0 && down <= 0) return;
      // Only at the edges: reading the scroll room measures layout.
      if (up > 0 ? scrollTop > 0 : scrollTop < canvas.scrollHeight - canvas.clientHeight) {
        canvas.scrollTop += up > 0 ? -speed(up) : speed(down);
        frame = requestAnimationFrame(step);
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(step); };
    const begin = () => {
      const from = wsTilesRef.current.findIndex((entry) => entry.id === tileId);
      if (from < 0) return false;
      started = true;
      measure();
      dragSlots.current = tileSlots(grid, wsTilesRef.current.map((entry) => entry.id));
      // A drag is never a click: the canvas must not scroll to the tile on release.
      if (pointerIntent.current) pointerIntent.current.cancelled = true;
      try { header.setPointerCapture(pointerId); } catch { /* the pointer is already gone */ }
      window.getSelection()?.removeAllRanges();
      document.documentElement.classList.add("is-dragging-tile");
      ghost = createDragGhost(header.closest<HTMLElement>(".tile") ?? header, tileId, pointer.x, pointer.y);
      setLayoutPreview(true);
      updateDrag({ id: tileId, from, to: from });
      return true;
    };
    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onCancel);
      window.removeEventListener("resize", measure);
      canvas.removeEventListener("scroll", onScroll);
      if (endTileDrag.current === cancel) endTileDrag.current = null;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (!started) return;
      // The release after a drag must not click what is under the header.
      const swallow = (click: MouseEvent) => { click.preventDefault(); click.stopPropagation(); };
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, true), 0);
      try { if (header.hasPointerCapture(pointerId)) header.releasePointerCapture(pointerId); } catch { /* released with the pointer */ }
      document.documentElement.classList.remove("is-dragging-tile");
      document.documentElement.classList.remove("is-tile-detaching");
      ghost?.remove();
      ghost = null;
      const current = dragRef.current;
      const overWorkspace = useTileDragTarget.getState().overWorkspace;
      setOverWorkspace(null);
      if (commit && current) {
        const state = useStore.getState();
        const moved = state.tiles.find((entry) => entry.id === current.id);
        if (HAS_TAURI && moved && isSessionTile(moved) && outsideWindow()) {
          // Dropped outside the window: the session opens in its own window
          // there, the tile's size, its header under the pointer.
          const box = header.closest<HTMLElement>(".tile")?.getBoundingClientRect();
          placeTileWindow(moved.id, {
            x: window.screenX + pointer.x - (origin.x - (box?.left ?? origin.x)),
            y: window.screenY + pointer.y - (origin.y - (box?.top ?? origin.y)),
            width: box?.width ?? 0,
            height: box?.height ?? 0,
          });
          state.detachTile(moved.id);
        } else if (!insideCanvas() && overWorkspace && moved) {
          useTileDragTarget.setState({ drop: { session: wsKeyOf(moved), tileId: moved.id, wsId: overWorkspace } });
        } else if (insideCanvas() && current.to !== current.from) {
          const target = wsTilesRef.current[current.to];
          if (target) state.reorderTile(current.id, target.id);
        }
      }
      updateDrag(null);
      setLayoutPreview(false);
    };
    const cancel = () => finish(false);
    function onMove(move: PointerEvent) {
      if (move.pointerId !== pointerId) return;
      pointer = { x: move.clientX, y: move.clientY };
      if (!started) {
        if (Math.hypot(pointer.x - origin.x, pointer.y - origin.y) < TILE_DRAG_THRESHOLD) return;
        if (!begin()) { cancel(); return; }
      }
      move.preventDefault();
      schedule();
    }
    function onUp(up: PointerEvent) {
      if (up.pointerId !== pointerId) return;
      pointer = { x: up.clientX, y: up.clientY };
      // Settle on where the pointer was released before committing.
      if (started) step();
      finish(true);
    }
    function onCancel(lost: Event) {
      if (lost instanceof PointerEvent && lost.pointerId !== pointerId) return;
      cancel();
    }
    function onKey(key: KeyboardEvent) {
      if (key.key !== "Escape" || !started) return;
      key.preventDefault();
      key.stopPropagation();
      cancel();
    }
    endTileDrag.current = cancel;
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onCancel);
    window.addEventListener("resize", measure);
    canvas.addEventListener("scroll", onScroll, { passive: true });
  }, [updateDrag]);
  // A drag in progress ends with the canvas; the preview pauses terminal
  // fits, so it is never left paused.
  useEffect(() => () => {
    endTileDrag.current?.();
    setLayoutPreview(false);
  }, []);

  // Ctrl+Option (Ctrl+Alt) + arrows move the active tile: left and right
  // through the tile order, up and down to the tile above or below it. With
  // Shift they resize it by half a column or row. Off macOS a focused code
  // editor keeps the keys (Ctrl+Alt+Up/Down add cursors there).
  const layoutRef = useRef({ arrangement, full: false });
  useEffect(() => {
    layoutRef.current = { arrangement, full: !!effFull };
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const step = ARROW_STEPS[event.key];
      if (!step || !event.ctrlKey || !event.altKey || event.metaKey || event.isComposing || hubOnScreen()) return;
      if (!IS_MAC && event.target instanceof Element && event.target.closest(".cm-editor")) return;
      const state = useStore.getState();
      const order = wsTilesRef.current;
      const index = order.findIndex((entry) => entry.id === state.activeId);
      const { arrangement: current, full } = layoutRef.current;
      const grid = gridRef.current;
      if (index < 0 || full || !grid) return;
      event.preventDefault();
      event.stopPropagation();
      const id = order[index].id;
      if (event.shiftKey) {
        const span = current.spans.get(id);
        if (!span) return;
        const half = (value: number) => Math.round(value * 2) / 2;
        const c = Math.max(0.5, Math.min(current.columns, half(span.c / (current.tracks / current.columns) + step[0] / 2)));
        const r = Math.max(0.5, Math.min(MAX_TILE_ROWS, half(span.r / 2 + step[1] / 2)));
        state.setTileSpan(state.activeWorkspaceId, id, c, r);
        return;
      }
      let target = -1;
      if (step[0]) target = index + step[0];
      else {
        const slots = tileSlots(grid, order.map((entry) => entry.id));
        const from = slots[index];
        const middle = (from.left + from.right) / 2;
        let best = Infinity;
        slots.forEach((slot, candidate) => {
          if (candidate === index || middle < slot.left || middle >= slot.right) return;
          const distance = step[1] < 0 ? from.top - slot.bottom : slot.top - from.bottom;
          if (distance >= -1 && distance < best) {
            best = distance;
            target = candidate;
          }
        });
      }
      if (target >= 0 && target < order.length) state.reorderTile(id, order[target].id);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Folder drops from Finder open the new-session form for that folder.
  useEffect(() => installPathDrops(), []);
  const pathDrag = usePathDrag();

  // Shift+click headers to select tiles for broadcast; Esc or a click on the
  // empty canvas clears the selection.
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const toggleSelected = useCallback((id: string) => {
    setSelectedIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  }, []);
  const clearSelection = useCallback(() => setSelectedIds([]), []);
  // Tiles in this workspace with a coding agent in the foreground, read from
  // the activity rows the tiles already poll.
  const agentTileIds = useCallback(() => wsTilesRef.current.filter(isSessionTile)
    .filter((tile) => runningAgent(tile.session ?? tile.name, tile.window, tile.host) !== undefined)
    .map((tile) => tile.id), []);
  const selectAgents = useCallback(() => setSelectedIds((current) => [...new Set([...current, ...agentTileIds()])]), [agentTileIds]);
  // The command palette selects every visible tile, or every agent tile, for a broadcast.
  useEffect(() => {
    // Only terminals take part in a broadcast; file tiles have nothing to type into.
    const selectVisible = () => setSelectedIds(wsTilesRef.current.filter(isSessionTile).map((tile) => tile.id));
    const selectAgentTiles = () => setSelectedIds(agentTileIds());
    window.addEventListener("pzza:broadcast-visible", selectVisible);
    window.addEventListener("pzza:broadcast-agents", selectAgentTiles);
    return () => {
      window.removeEventListener("pzza:broadcast-visible", selectVisible);
      window.removeEventListener("pzza:broadcast-agents", selectAgentTiles);
    };
  }, [agentTileIds]);
  useEffect(() => {
    if (!selectedIds.length) return;
    const onKey = (event: KeyboardEvent) => { if (escapeIsFree(event)) clearSelection(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedIds.length, clearSelection]);
  // Keyboard/programmatic selection still scrolls immediately. Pointer
  // selection waits for release so holding or dragging never moves the canvas.
  useEffect(() => {
    if (activeId && !pointerIntent.current) showTile(activeId);
  }, [activeId, showTile]);

  // Every tile stays mounted for the life of the session - switching workspaces,
  // hiding, or maximizing only toggles CSS visibility. Re-mounting would
  // re-attach the terminal to tmux, renegotiate its size, and paint garbage
  // until a reload; keeping it alive avoids that entirely.
  const noneVisible = wsTiles.length === 0 && !windowTile;
  const emptyWorkspace = noneVisible ? workspaces.find((workspace) => workspace.id === activeWorkspaceId)?.name : undefined;
  const animatedBackground = useStore((s) => s.animatedBackground);

  const effFull = windowTileId ?? fullId;
  // Saved spans: a row unit is the height the auto layout gives a row, set
  // from the live canvas height. With 1fr rows the tracks in use stretched to
  // fill the canvas, so a lone tile (or a lone row) never got shorter when
  // resized, and the size only showed once another tile arrived.
  const sizedRows = arrangement.sized && !effFull;
  // The auto rows share the canvas height, so a row unit is as tall as in the
  // automatic layout. Tiles pushed further down scroll into view; no tile is
  // taller than the canvas (see arrangeTiles).
  const rowTrackCount = screenRowTracks(arrangement);
  useLayoutEffect(() => {
    const grid = gridRef.current;
    const canvas = grid?.parentElement;
    if (!grid || !canvas || !sizedRows) {
      grid?.style.removeProperty("--row-track");
      return;
    }
    const apply = () => {
      const style = getComputedStyle(canvas);
      const height = canvas.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      const gap = parseFloat(getComputedStyle(grid).rowGap) || 0;
      // The resize grips preview with the same formula (see tileBox).
      grid.style.setProperty("--row-track", `${sizedRowTrack(height, gap, rowTrackCount)}px`);
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [sizedRows, rowTrackCount]);
  // A resize grip's drag, resolved against the grid as laid out when it
  // starts: each reachable size is arranged as if saved and measured with the
  // same track sizes the browser gets (see chooseResize), so the outline is
  // exactly where the tile ends up.
  const resizerFor = (id: string, from: TileSpan) => (): TileResizer | null => {
    const grid = gridRef.current;
    const canvas = grid?.parentElement;
    if (!grid || !canvas) return null;
    const gridStyle = getComputedStyle(grid);
    const canvasStyle = getComputedStyle(canvas);
    const rect = grid.getBoundingClientRect();
    const left = rect.left + grid.clientLeft + parseFloat(gridStyle.paddingLeft);
    const top = rect.top + grid.clientTop + parseFloat(gridStyle.paddingTop);
    const layout = {
      ids: wsTiles.map((entry) => entry.id),
      saved: workspaceSpans(tileSpan, activeWorkspaceId),
      setting: columns,
      size: canvasSize,
      maxRows: MAX_TILE_ROWS,
      box: {
        width: grid.clientWidth - parseFloat(gridStyle.paddingLeft) - parseFloat(gridStyle.paddingRight),
        height: canvas.clientHeight - parseFloat(canvasStyle.paddingTop) - parseFloat(canvasStyle.paddingBottom),
        gap: parseFloat(gridStyle.rowGap) || 0,
      },
    };
    return (axis: ResizeAxis, edgeX: number, edgeY: number) => {
      const choice = chooseResize(layout, id, axis, from, { x: edgeX - left, y: edgeY - top });
      if (!choice) return null;
      const { span, box } = choice;
      return { c: span.c, r: span.r, left: box.left + left, top: box.top + top, width: box.width, height: box.height };
    };
  };
  // The session the question about ending it is for, and the agent that would stop with it.
  const closingTile = sessionTileById(tiles, closing);
  const closingAgent = closingTile && runningAgent(closingTile.session ?? closingTile.name, closingTile.window, closingTile.host);
  // Only tiles currently on screen take part in a broadcast.
  const selectedTiles = wsTiles.filter(isSessionTile).filter((tile) => selectedIds.includes(tile.id) && (!effFull || tile.id === effFull));
  // The composer slides away with its last chips once fewer than two tiles are selected.
  const broadcast = useBroadcastPresence(selectedTiles.length >= 2
    ? selectedTiles.map((entry) => ({ id: entry.id, name: sessionDisplayName(entry, tileTitles), agent: runningAgent(entry.session ?? entry.name, entry.window, entry.host) }))
    : null);
  // Everything that can move a tile: the (previewed) order and spans, the
  // columns, the visible set, the maximized tile, the workspace, the spacing
  // and the broadcast bar. Tiles measure for their move animation only when
  // this changes, never on an unrelated render of the grid.
  const layoutDependency = [
    activeWorkspaceId, effFull ?? "", arrangement.columns, tracks, spacing, selectedTiles.length >= 2 ? "broadcast" : "",
    previewTiles.map((entry) => {
      const span = arrangement.spans.get(entry.id);
      return `${entry.id}:${span?.c ?? ""}x${span?.r ?? ""}`;
    }).join("\0"),
  ].join("\n");

  const duplicate = async (source: Session) => {
    if (duplicationPending.current) throw new Error("A session duplication is already running.");
    duplicationPending.current = true;
    setDuplicating(source.id);
    setDuplicateError(null);
    const host = source.host ?? connection.host ?? undefined;
    const workspace = tileWorkspaceId(assignment, source);
    try {
      const copy = await duplicateSession(source.session ?? source.name, source.window, host);
      const store = useStore.getState();
      const id = host ? `${host}::${copy.name}` : copy.name;
      store.assignSession(id, existingWorkspaceId(store, workspace));
      // The copy shows its own tmux name ("<name> Copy"), never a label that
      // differs from it, nor one an earlier tile of that name left behind.
      store.forgetTileState([id]);
      store.openSession(copy.name, copy.cwd, host);
      return id;
    } catch (error) {
      setDuplicateError(error instanceof Error ? error.message : "Could not duplicate the session");
      throw error;
    } finally {
      duplicationPending.current = false;
      setDuplicating(null);
    }
  };

  // Esc restores the maximized tile when nothing focused consumes the key.
  useEffect(() => {
    if (!effFull) return;
    const onKey = (event: KeyboardEvent) => {
      if (!escapeIsFree(event)) return;
      event.preventDefault();
      setFullId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [effFull, setFullId]);

  // A terminal tile is renamed on its device (its tmux session or window); a
  // renamed session's tiles stay selected (and maximized, see renameSessionTiles) under their new ids. A
  // file or folder tile only has a display name. Resolves to the tile's id and
  // the name it now has.
  const rename = async (tile: Tile, value: string): Promise<{ tileId: string; name: string }> => {
    if (isFileTile(tile)) {
      useStore.getState().renameTile(tile.id, value);
      return { tileId: tile.id, name: value.trim() || tile.name };
    }
    let tileId = tile.id;
    const follow = (event: Event) => {
      const moved = movedTilesOf(event);
      if (moved && Object.hasOwn(moved, tileId)) tileId = moved[tileId];
    };
    window.addEventListener(TILES_RENAMED_EVENT, follow);
    try {
      return { name: await renameSessionTile(tile.id, value), tileId };
    } finally {
      window.removeEventListener(TILES_RENAMED_EVENT, follow);
    }
  };

  // Renamed tiles (here, in another window, or on another Mac) stay
  // selected under their new ids.
  useEffect(() => {
    const onRenamed = (event: Event) => {
      const moved = movedTilesOf(event);
      if (!moved) return;
      const next = (id: string) => (Object.hasOwn(moved, id) ? moved[id] : id);
      setSelectedIds((current) => current.map(next));
    };
    // An attach that followed a renamed session: the device's tiles follow too.
    const onFollowed = (event: Event) => {
      const host: unknown = event instanceof CustomEvent && event.detail && typeof event.detail === "object" ? event.detail.host : undefined;
      if (typeof host === "string") void followRenamedSessions(host);
    };
    window.addEventListener(TILES_RENAMED_EVENT, onRenamed);
    window.addEventListener(SESSION_FOLLOWED_EVENT, onFollowed);
    return () => {
      window.removeEventListener(TILES_RENAMED_EVENT, onRenamed);
      window.removeEventListener(SESSION_FOLLOWED_EVENT, onFollowed);
    };
  }, []);

  // A listing of the connected device that misses a tile's session: it may
  // have been renamed elsewhere.
  useEffect(() => {
    if (!allSessions.length) return;
    const live = new Set(allSessions.map((session) => session.name));
    const state = useStore.getState();
    if (state.tiles.some((tile) => isSessionTile(tile) && tile.host === undefined && !live.has(tile.session ?? tile.name))) {
      void followRenamedSessions(state.connection.host ?? "");
    }
  }, [allSessions]);

  const startRename = (tile: Tile, shown: string) => {
    if (renaming?.pending) return;
    renameSettled.current = false;
    setRenaming({ id: tile.id, val: shown, initial: shown });
  };
  // What the command palette asks of one tile; each opens what its header button does.
  const tileAction = useRef<(tile: TileActionRequest) => void>(() => {});
  tileAction.current = ({ tileId, kind }) => {
    const tile = tiles.find((entry) => entry.id === tileId);
    if (!tile) return;
    if (kind === "rename") startRename(tile, sessionDisplayName(tile, tileTitles));
    else if (kind === "terminate") { setCloseError(null); setClosing(tileId); }
    else {
      const box = gridRef.current?.querySelector(`[data-tile-id="${CSS.escape(tileId)}"]`);
      const anchor = (box?.querySelector('button[aria-label="Move or hand over"]:not([disabled])') ?? box?.querySelector(".tile-head") ?? box)?.getBoundingClientRect();
      if (anchor) setMoveFor({ id: tileId, x: anchor.right, y: anchor.bottom });
    }
  };
  useEffect(() => onTileAction((request) => tileAction.current(request)), []);
  const cancelRename = () => {
    renameSettled.current = true;
    setRenaming(null);
  };
  const commitRename = (tile: Tile) => {
    if (renameSettled.current || !renaming || renaming.id !== tile.id) return;
    renameSettled.current = true;
    const { val, initial } = renaming;
    // Unchanged: nothing is renamed, even when the shown title is not a valid session name.
    if (val.trim() === initial.trim() || (isSessionTile(tile) && !val.trim() && !tileTitles[tile.id])) {
      setRenaming(null);
      return;
    }
    // Empty on a terminal tile drops an earlier display override, as before.
    if (isSessionTile(tile) && !val.trim()) {
      renameTile(tile.id, "");
      setRenaming(null);
      return;
    }
    setRenaming({ ...renaming, pending: true });
    const done = () => setRenaming((current) => (current?.id === tile.id && current.pending ? null : current));
    rename(tile, val).then(done, (error: unknown) => {
      done();
      setRenameError(error instanceof Error ? error.message : "Could not rename the session.");
    });
  };

  const canvasControl = useRef({ fullId, duplicate, rename });
  canvasControl.current = { fullId, duplicate, rename };
  useEffect(() => {
    const requireTile = (id: unknown) => {
      const state = useStore.getState();
      const target = state.tiles.find(item => item.id === id);
      if (!target) throw new Error("The requested session tile is not open.");
      return target;
    };
    const requireSessionTile = (id: unknown) => {
      const target = requireTile(id);
      if (!isSessionTile(target)) throw new Error("This is a file tile without a session. Open a terminal in it first, or close it.");
      return target;
    };
    const reveal = (id: unknown) => {
      const target = requireTile(id);
      const state = useStore.getState();
      state.setWorkspace(tileWorkspaceId(state, target));
      state.unhideTile(target.id); state.setActive(target.id);
      return target;
    };
    const maximize = (args: { tileId?: unknown; enabled?: unknown }) => {
      const target = args.enabled ? reveal(args.tileId) : requireTile(args.tileId);
      const { activeWorkspaceId: shown, fullTiles, setFullTile: setFull } = useStore.getState();
      if (args.enabled) setFull(shown, target.id);
      // Restored wherever it is maximized, on screen or not.
      else for (const [workspaceId, tileId] of Object.entries(fullTiles)) if (tileId === target.id) setFull(workspaceId, null);
      return { tileId: target.id, enabled: args.enabled };
    };
    const cleanups = [
      registerAppControlState("canvas", () => ({ fullTileId: canvasControl.current.fullId, focusTileId: canvasControl.current.fullId, duplicating: duplicationPending.current })),
      // Focus mode is the maximize: the focused tile fills the canvas.
      registerAppControlHandler("set_focus_mode", maximize),
      registerAppControlHandler("set_fullscreen", maximize),
      registerAppControlHandler("duplicate_tile", async args => ({ tileId: await canvasControl.current.duplicate(requireSessionTile(args.tileId)) })),
      registerAppControlHandler("rename_tile", args => canvasControl.current.rename(requireTile(args.tileId), String(args.name))),
      registerAppControlHandler("terminate_tile", async args => {
        const current = requireSessionTile(args.tileId);
        const state = useStore.getState();
        const affected = state.tiles.filter(isSessionTile).filter(item => (item.host ?? state.connection.host ?? "") === (current.host ?? state.connection.host ?? "") &&
          (item.session ?? item.name) === (current.session ?? current.name) && (current.window === undefined || item.window === current.window));
        if (hasUnsavedEditors(affected.map(item => item.id))) throw new Error("Save or explicitly discard affected editor buffers before terminating this session.");
        const outcome = await terminateTile(current, sessionConnection(current.host, state.connection).host ?? "");
        for (const item of affected) useStore.getState().closeTile(item.id);
        // A window that had already closed only loses its tile.
        return outcome === "already-closed" ? { terminated: [], closed: affected.map(item => item.id), alreadyClosed: true } : { terminated: affected.map(item => item.id) };
      }),
    ];
    return () => cleanups.forEach(cleanup => cleanup());
  }, []);

  const sessionParts = (t: Session, visible: boolean, tileWs: string): TileParts => {
    const base = t.session ?? t.name;
    const { cmd, args } = attachCommand(sessionConnection(t.host, connection), base, t.cwd, t.window);
    const isLocal = !sessionConnection(t.host, connection).host;
    // The list holds the connected device's sessions; another's may share a name.
    const rs = t.host ? undefined : allSessions.find((s) => s.name === base);
    const folder = tileFolder(t, sessionPaths);
    const codeOpen = editorOpen(tileCode[t.id]);
    const sideOpen = tileCode[t.id]?.open ?? false;
    const pageOpen = sideOpen && !codeOpen;
    const pageLabel = pageOpen ? "Close browser" : "Browser";
    const togglePage = () => { if (pageOpen) useStore.getState().closeTilePage(t.id); else void showTilePage(t.id); };
    // Header actions, shared by the inline buttons and the narrow-tile More menu.
    const toggleCode = () => {
      if (codeOpen) {
        void confirmEditorDiscard([t.id]).then((confirmed) => { if (confirmed) toggleTileCode(t.id); });
        return;
      }
      // Open immediately at the best known path; a remote tile's live
      // cwd lookup is an ssh round trip and must not delay the panel.
      const hadRoot = !!tileCode[t.id]?.root;
      toggleTileCode(t.id, folder);
      if (hadRoot) return;
      // Then re-root at the terminal's live cwd (a fresh session has
      // no scanned path yet), unless a folder or file was picked meanwhile.
      void fetchSessionPath(base, t.host, t.window).then((live) => {
        const current = useStore.getState().tileCode[t.id];
        if (live && live !== folder && current?.open && !current.path && current.root === folder) {
          setTileCodeRoot(t.id, live);
        }
      });
    };
    const codeLabel = codeOpen ? "Back to terminal" : "Code editor";
    return {
      icon: <LiveSessionIcon session={base} window={t.window} host={t.host} />,
      device: { host: t.host, name: tileDevice(t.host) },
      actions: {
        mic: (<DictationButton tileId={t.id} activate={() => activateTile(t.id)} />),
        code: (<button
          className={`tile-btn ${codeOpen ? "tile-btn-on" : ""}`}
          title={codeLabel}
          aria-label={codeLabel}
          onMouseDown={(e) => e.stopPropagation()}
          onPointerEnter={() => void TileCodePanel.preload()}
          onClick={(e) => {
            e.stopPropagation();
            toggleCode();
          }}
        >
          <FileCode size={13} />
        </button>),
        page: (<button className={`tile-btn ${pageOpen ? "tile-btn-on" : ""}`} title={pageLabel} aria-label={pageLabel} onMouseDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); togglePage(); }}>
          <Globe size={13} />
        </button>),
        // Both read the session's folder, so they wait until it is known.
        worktrees: folder ? <WorktreesButton tileId={t.id} /> : undefined,
        checkpoints: folder ? <CheckpointsButton tileId={t.id} host={t.host ?? connection.host ?? ""} path={folder} visible={visible} /> : undefined,
        duplicate: (<button
          className="tile-btn"
          title="Duplicate session"
          aria-label="Duplicate session"
          disabled={duplicating !== null}
          aria-busy={duplicating === t.id}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); void duplicate(t).catch(() => {}); }}
        >
          {showDuplicateSpinner && duplicating === t.id ? <Loader2 size={13} className="async-spinner" /> : <Copy size={13} />}
        </button>),
        // Its own native window, same workspace (src/tileWindows.ts); desktop app only.
        detach: HAS_TAURI ? (<button
          className="tile-btn"
          title="Detach into its own window"
          aria-label="Detach into its own window"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            detachTile(t.id);
          }}
        >
          <PictureInPicture2 size={13} />
        </button>) : undefined,
        close: (<button
          className="tile-btn tile-btn-danger"
          title="Terminate"
          aria-label="Terminate"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            setCloseError(null);
            setClosing(t.id);
          }}
        >
          <X size={14} />
        </button>),
      },
      // The same actions as items of the header's "…" menu, for a narrow tile.
      menu: {
        code: { label: codeLabel, icon: FileCode, on: codeOpen, onSelect: () => toggleCode() },
        page: { label: pageLabel, icon: Globe, on: pageOpen, onSelect: togglePage },
        duplicate: { label: "Duplicate session", icon: Copy, disabled: duplicating !== null, onSelect: () => { void duplicate(t).catch(() => {}); } },
        ...(HAS_TAURI ? { detach: { label: "Detach into its own window", icon: PictureInPicture2, onSelect: () => detachTile(t.id) } } : {}),
      },
      bodyClass: sideOpen ? `tile-body-code-${tileCode[t.id]?.layout ?? "side-by-side"}` : "",
      body: <>
        {((refreshingLocal && (refreshingSessions === null || refreshingSessions.includes(t.session ?? t.name))) || launchCheckLocal) && isLocal ? <div className="term-surface term-refreshing" role="status">
          {refreshingLocal && !launchCheckLocal ? <><Loader2 size={14} className="sw-spin" aria-hidden="true" /> {restoringLocal ? "Restoring session…" : "Refreshing session…"}</> : null}
        </div> : <ErrorBoundary key={isLocal ? `${t.id}:${localGeneration}` : t.id} label="This terminal" className="term-surface term-refreshing">
          {/* One broken tile never takes the grid with it; its session keeps running in tmux. */}
          <Terminal
            tileId={t.id}
            name={base}
            host={t.host ?? connection.host ?? undefined}
            cmd={cmd}
            args={args}
            cwd={t.cwd}
            window={t.window}
            active={activeId === t.id}
            onStatus={(s) => setStatus(t.id, s)}
          />
        </ErrorBoundary>}
        <WorkTracker tileId={t.id} session={base} window={t.window} host={t.host} />
        {/* Never over the tile in use, an open editor, a lost session or an approval that waits. */}
        <IdleVeil session={base} window={t.window} host={t.host} onScreen={visible} off={!idleShade || activeId === t.id || fullId === t.id || sideOpen || statuses[t.id] === "failed" || !!pendingPermissions[t.id]} />
        {codeOpen ? <TileCodePanel tileId={t.id} /> : null}
        {pageOpen ? <ErrorBoundary label="The page" className="tile-code"><TilePage tileId={t.id} host={t.host ?? connection.host ?? ""} session={base} deviceName={tileDevice(t.host)} active={activeId === t.id} /></ErrorBoundary> : null}
        {sideOpen ? <CodeSplitHandle tileId={t.id} /> : null}
      </>,
      footer: <>
        <ErrorBoundary label="Checkpoints" variant="quiet">
          <TileCheckpoints tileId={t.id} session={base} window={t.window} host={t.host} gitHost={t.host ?? connection.host ?? ""} path={folder} />
        </ErrorBoundary>
        {statusBarShown ? <ErrorBoundary label="The status bar" variant="quiet">
        <TileStatusStrip tileId={t.id} session={base} window={t.window} host={t.host} gitHost={t.host ?? connection.host ?? ""} visible={visible} path={folder} createdAt={rs?.createdAt}
          workspaceId={tileWs} workspace={workspaces.find((w) => w.id === tileWs)?.name ?? tileWs} />
        </ErrorBoundary> : null}
      </>,
    };
  };

  // A file or folder tile is only its editor, full-tile: no terminal or
  // footer. One on another device wears that device's badge, and its editor
  // reads and writes there (TileCodePanel takes the tile's host). Its first
  // action turns it into a session on the same device.
  const fileParts = (t: FileTile): TileParts => {
    const converting = convertingFiles.includes(t.id);
    const kind = t.folder !== undefined ? "folder" : "file";
    const deviceName = t.host ? tileDevice(t.host) : "";
    const close = () => {
      void confirmEditorDiscard([t.id]).then((confirmed) => {
        if (!confirmed) return;
        closeTile(t.id);
      });
    };
    return {
      icon: kind === "folder" ? <Folder size={14} aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />,
      ...(t.host ? { device: { host: t.host, name: deviceName, title: `This ${kind} is on ${deviceName}` } } : {}),
      actions: {
        terminal: (<button
          className="tile-btn"
          title={`Open terminal here\nStarts a session in ${fileTileFolder(t)}${t.host ? ` on ${deviceName}` : ""} and keeps this ${kind} open beside it`}
          aria-label="Open terminal here"
          disabled={converting}
          aria-busy={converting || undefined}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            void openTerminalInFileTile(t.id);
          }}
        >
          {converting ? <Loader2 size={13} className="async-spinner" /> : <TerminalIcon size={13} />}
        </button>),
        close: (<button
          className="tile-btn tile-btn-danger"
          title="Close"
          aria-label="Close"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            close();
          }}
        >
          <X size={14} />
        </button>),
      },
      bodyClass: "tile-body-code-full tile-body-file",
      body: <TileCodePanel tileId={t.id} />,
    };
  };

  const tile = (t: Tile) => {
    const wsColor = workspaces.find(
      (w) => w.id === tileWorkspaceId(assignment, t),
    )?.color;
    const status = statuses[t.id] ?? "idle";
    const waiting = waitingByTile.get(t.id);
    const displayStatus = status === "failed" ? "failed" : "idle";
    const displayName = sessionDisplayName(t, tileTitles);
    const isRenaming = renaming?.id === t.id;
    const shortcutIdx = wsTiles.findIndex((x) => x.id === t.id);
    const isFull = fullId === t.id;
    const toggleFull = () => {
      activateTile(t.id);
      setFullId(isFull ? null : t.id);
    };
    const toggleMove = (anchor: DOMRect) => setMoveFor(moveFor?.id === t.id ? null : { id: t.id, x: anchor.right, y: anchor.bottom });
    const hide = () => hideTile(t.id);
    // Hiding a terminal keeps its session running; a file tile simply stays open.
    const hideLabel = isFileTile(t) ? "Hide" : "Hide (keeps running)";
    const borderBg = wsColor
      ? `linear-gradient(140deg, ${wsColor} 0%, var(--border) 22%)`
      : undefined;
    // Spans in grid tracks from the arrangement: saved sizes win, the other
    // tiles share their rows (see arrangeTiles). Tiles outside the grid
    // (hidden, other workspaces) keep a placeholder span.
    const trackSpan = arrangement.spans.get(t.id) ?? { c: columnTracks, r: 2 };
    const previewOrder = drag ? previewTiles.indexOf(t) : -1;
    const spanStyle = effFull
      ? undefined
      : {
          gridColumn: `span ${trackSpan.c}`,
          gridRow: `span ${trackSpan.r}`,
          // The drag preview reorders with CSS order, so no terminal is moved in the DOM.
          ...(previewOrder >= 0 ? { order: previewOrder } : {}),
        };
    const isActive = activeId === t.id;
    // Visible only when in the active workspace, not hidden, and (if a tile is
    // maximized) the maximized one. Everything else is display:none but stays
    // mounted.
    const tileWs = tileWorkspaceId(assignment, t);
    const visible = windowTileId !== undefined || (inGrid(gridState, activeWorkspaceId, t) && (!effFull || isFull));
    const isSelected = visible && selectedIds.includes(t.id);
    const parts = isFileTile(t) ? fileParts(t) : sessionParts(t, visible, tileWs);
    const cls = [
      "tile",
      isFileTile(t) ? "tile-file" : "",
      visible ? "" : "tile-off",
      isActive ? "tile-active" : "",
      dragId === t.id ? "tile-dragging" : "",
      // The tile you haven't clicked gets a very light grey wash so the active
      // one stands out. Skipped while maximized.
      !isActive && !isFull ? "tile-inactive" : "",
      isSelected ? "tile-selected" : "",
      waiting?.kind === "asks" && !isSelected ? "tile-asks" : "",
    ]
      .filter(Boolean)
      .join(" ");
    return (
      <motion.div
        key={t.id}
        data-tile-id={t.id}
        className={cls}
        style={{
          ...(spanStyle ?? {}),
          ...(borderBg
            ? { border: "1px solid transparent" }
            : {}),
        }}
        layout={visible && !effFull ? "position" : false}
        layoutDependency={layoutDependency}
        // Fullscreen fades in without scaling: zooming the tile stretches the
        // terminal text and always reads as broken. The fade goes to the glass
        // and the content each (--tile-enter, global.css), never to the tile:
        // opacity there would leave its glass without blur until the end.
        initial={{ "--tile-enter": isFull ? 0 : 1 }}
        animate={{ "--tile-enter": 1 }}
        transition={TILE_SPRING}
        onPointerDownCapture={(event) => {
          pointerIntent.current = {
            id: t.id, pointer: event.pointerId, x: event.clientX, y: event.clientY,
            started: performance.now(),
            cancelled: event.button !== 0 || !!(event.target instanceof Element && event.target.closest("button, input, select, a")),
          };
        }}
        onMouseDown={() => activateTile(t.id)}
      >
        <div className="tile-glass" aria-hidden="true" />
        <SessionHeader
          // Drag the header to move the tile (see startTileDrag); never while
          // maximized or while its title is being edited.
          onPointerDown={!effFull && !isRenaming ? (event) => startTileDrag(event, t.id) : undefined}
          onMouseDownCapture={(e) => {
            // Shift+click selects; keep the browser from extending a text selection.
            if (e.shiftKey && !(e.target instanceof Element && e.target.closest("button, input"))) e.preventDefault();
          }}
          onClickCapture={(e) => {
            // Shift+click anywhere on the header (title included, buttons
            // excluded) toggles this tile in the broadcast selection. A file
            // tile has no terminal to broadcast to.
            if (!e.shiftKey || (e.target instanceof Element && e.target.closest("button, input"))) return;
            e.preventDefault();
            e.stopPropagation();
            if (isSessionTile(t)) toggleSelected(t.id);
          }}
          onDoubleClick={(e) => {
            // Double-clicking the header background maximizes or restores.
            // Controls and the title (click to rename) keep their own behavior.
            if (e.target instanceof Element && e.target.closest("button, input, select, textarea, a, [contenteditable='true'], .tile-title")) return;
            e.preventDefault();
            toggleFull();
          }}
          status={displayStatus}
          waiting={waiting}
          icon={parts.icon}
          title={isRenaming ? (
            <input
              className="tile-title-input"
              autoFocus
              value={renaming.val}
              readOnly={renaming.pending}
              aria-busy={renaming.pending || undefined}
              aria-label={isSessionTile(t) ? "Session name" : "Tile name"}
              spellCheck={false}
              onMouseDown={(e) => e.stopPropagation()}
              onChange={(e) => setRenaming((current) => (current && !current.pending ? { ...current, val: e.target.value } : current))}
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitRename(t);
                else if (e.key === "Escape" && !renaming.pending) cancelRename();
                else return;
                // The field is gone: the keyboard goes back to the tile. One that is being renamed takes it itself.
                requestAnimationFrame(() => { if (document.activeElement === document.body && gridRef.current) switchTilePart(gridRef.current, t.id); });
              }}
              onBlur={() => {
                // Switching to another app is not a decision: a terminal tile's
                // rename changes its device, so the edit waits for Enter or a
                // click elsewhere in the app.
                if (isSessionTile(t) && !document.hasFocus()) return;
                commitRename(t);
              }}
            />
          ) : (
            <span
              className="tile-title"
              title={`${isFileTile(t) ? fileTilePath(t) : displayName}\nClick to rename`}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                startRename(t, renameStartValue(t, tileTitles));
              }}
            >
              {displayName}
            </span>
          )}
          shortcut={windowTileId === undefined && shortcutIdx >= 0 && shortcutIdx < 9 ? shortcutIdx + 1 : undefined}
          device={parts.device}
          dragRegion={windowTileId !== undefined}
          actions={{
            ...parts.actions,
            move: (<button
              className="tile-btn"
              title="Move to a workspace or device, or hand over to another agent or account"
              aria-label="Move or hand over"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                toggleMove((e.currentTarget as HTMLElement).getBoundingClientRect());
              }}
            >
              <FolderInput size={13} />
            </button>),
            fullscreen: (<button
              className={`tile-btn ${isFull ? "tile-btn-on" : ""}`}
              title={isFull ? "Restore (Esc)" : "Maximize (double-click the header)"}
              aria-label={isFull ? "Restore" : "Maximize"}
              aria-pressed={isFull}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                toggleFull();
              }}
            >
              {isFull ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>),
            hide: (<button
              className="tile-btn"
              title={hideLabel}
              aria-label={hideLabel}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                hide();
              }}
            >
              <EyeOff size={13} />
            </button>),
            // In its own window: the window's buttons instead of detach, maximize and hide.
            ...(windowTile ? { detach: windowTile.actions, fullscreen: undefined, hide: undefined } : {}),
          }}
          tileId={t.id}
          menu={{
            ...parts.menu,
            move: { label: "Move or hand over", icon: FolderInput, onSelect: (anchor) => toggleMove(anchor) },
            fullscreen: { label: isFull ? "Restore" : "Maximize", icon: isFull ? Minimize2 : Maximize2, on: isFull, onSelect: () => toggleFull() },
            hide: { label: hideLabel, icon: EyeOff, onSelect: () => hide() },
            // A detached window keeps its own buttons in the header.
            ...(windowTile ? { detach: undefined, fullscreen: undefined, hide: undefined } : {}),
          }}
        />
        {borderBg ? <div className="tile-color-border" aria-hidden="true" style={{ background: borderBg }} /> : null}
        <div className={`tile-body ${parts.bodyClass}`}>
          {parts.body}
        </div>
        {parts.footer}
        {visible && !effFull ? (
          <TileResizeHandles
            span={{ c: trackSpan.c / columnTracks, r: trackSpan.r / 2 }}
            columns={arrangement.columns}
            resizer={resizerFor(t.id, { c: trackSpan.c / columnTracks, r: trackSpan.r / 2 })}
            onCommit={(c, r) => setTileSpan(activeWorkspaceId, t.id, c, r)}
            onReset={() => clearTileSpan(activeWorkspaceId, t.id)}
          />
        ) : null}
      </motion.div>
    );
  };

  return (
    <>
      <Modal open={duplicateError !== null} onClose={() => setDuplicateError(null)} title="Duplicate session" size="sm">
        <p role="alert">{duplicateError}</p>
        <div className="modal-actions"><button className="btn" onClick={() => setDuplicateError(null)}>Dismiss</button></div>
      </Modal>
      <Modal open={renameError !== null} onClose={() => setRenameError(null)} title="Rename session" size="sm">
        <p role="alert">{renameError}</p>
        <div className="modal-actions"><button className="btn" onClick={() => setRenameError(null)}>Dismiss</button></div>
      </Modal>
      <AgentSessionsHost />
      <DevicesHubHost />
      <WorktreesHost />
      <div
        ref={gridRef}
        className={`grid ${effFull ? "grid-full" : ""} ${sizedRows ? "grid-sized" : ""}`}
        style={{
          gridTemplateColumns: effFull
            ? "minmax(0, 1fr)"
            : `repeat(${tracks}, minmax(0, 1fr))`,
        }}
        onMouseDown={(e) => { if (e.target === e.currentTarget && selectedIds.length) clearSelection(); }}
      >
        {/* Reduced motion: tiles jump to their new places instead of gliding. */}
        <MotionConfig reducedMotion="user">{tiles.map(tile)}</MotionConfig>
      </div>
      {broadcast.shown ? (
        <BroadcastBar
          tiles={broadcast.shown} leaving={broadcast.leaving}
          agentTiles={agentTileIds()} onSelectAgents={selectAgents} onRemove={toggleSelected} onClear={clearSelection}
        />
      ) : null}
      {pathDrag.label && (pathDrag.target === "terminal" || pathDrag.target === "open") ? (
        // Fixed to the canvas's visible box so a scrolled canvas is still fully covered.
        <div className={`canvas-drop-overlay ${pathDrag.target === "open" ? "canvas-drop-overlay-on" : ""}`} aria-hidden="true" style={canvasBox()}>
          <div className="canvas-drop-label">
            {pathDrag.target === "terminal" ? <ClipboardPaste size={18} /> : <FolderOpen size={18} />}
            <span>{pathDrag.target === "terminal" ? "Drop to paste the path of" : "Drop to open"}</span>
            <code>{pathDrag.label}</code>
          </div>
        </div>
      ) : null}
      {noneVisible ? (
        <div className="grid-empty grid-empty-overlay">
          {/* With the animated background on, the one behind the whole grid shows here. */}
          {animatedBackground ? null : <AsciiBackdrop theme="graphite" seed={13} scrim="dim" />}
          <section className="tile empty-session-window" aria-label="Start the first session here">
            <h2>{emptyWorkspace ? <>What should run in <b>{emptyWorkspace}</b>?</> : "What should run first?"}</h2>
            <ErrorBoundary label="New session"><SessionMenu embedded close={() => {}} /></ErrorBoundary>
          </section>
        </div>
      ) : null}

      <Modal open={!!closing} onClose={() => { if (!terminating) setClosing(null); }} title={closingTile ? `Terminate ${sessionDisplayName(closingTile, tileTitles)}?` : "Terminate session"} size="sm">
        <p className="move-q">
          This ends the {closingTile?.window !== undefined ? "window" : "session"} and everything running in it{closingAgent ? `, ${agentLabelOf(closingAgent)} included` : ""}. It cannot be undone.
        </p>
        {closeError ? <p className="pj-error" role="alert">{closeError}</p> : null}
        <div className="modal-actions">
          <button className="btn" disabled={terminating} onClick={() => setClosing(null)}>Cancel</button>
          <button
            className="btn btn-danger"
            disabled={terminating}
            onClick={async () => {
              const current = sessionTileById(tiles, closing);
              if (!current || terminating) return;
              setTerminating(true);
              setCloseError(null);
              try {
                const affected = tiles.filter(isSessionTile).filter((tile) => (tile.host ?? connection.host ?? "") === (current.host ?? connection.host ?? "") &&
                  (tile.session ?? tile.name) === (current.session ?? current.name) &&
                  (current.window === undefined || tile.window === current.window));
                if (!await confirmEditorDiscard(affected.map((tile) => tile.id))) return;
                const close = () => {
                  for (const tile of affected) closeTile(tile.id);
                };
                try {
                  // A window that had already closed (409) only loses its tiles.
                  await terminateTile(current, sessionConnection(current.host, connection).host ?? "");
                } catch (error) {
                  // An unreachable device cannot terminate anything. Offer to
                  // close the windows here instead, leaving the session as is.
                  setClosing(null);
                  if (await confirmAction({
                    title: "Close without terminating?",
                    message: `Terminating on ${tileDevice(current.host)} failed. Close ${affected.length > 1 ? "these windows" : "this window"} anyway?`,
                    rows: [{ label: "Error", value: error instanceof Error ? error.message : String(error) }],
                    note: "Anything still running on the device keeps running.",
                    confirmLabel: "Close anyway",
                    danger: true,
                  })) close();
                  return;
                }
                close();
                setClosing(null);
              } catch (error) {
                setCloseError(error instanceof Error ? error.message : String(error));
              } finally {
                setTerminating(false);
              }
            }}
          >
            {terminating ? "Terminating…" : "Terminate"}
          </button>
        </div>
      </Modal>

      {moveDevice ? <MoveSessionDialog tileId={moveDevice.tileId} deviceId={moveDevice.deviceId} onClose={() => setMoveDevice(null)} /> : null}

      {moveFor
        ? createPortal(
            <div className="layout-pop-backdrop pzza-portal" onMouseDown={() => setMoveFor(null)}>
              <div
                ref={moveMenu}
                className="menu layout-pop"
                role="group"
                aria-label="Move or hand over"
                tabIndex={-1}
                style={{ right: window.innerWidth - moveFor.x, top: moveFor.y + 6 }}
                onMouseDown={(e) => e.stopPropagation()}
                onKeyDown={moveInMenu}
              >
                {(() => {
                  const target = tiles.find((x) => x.id === moveFor.id);
                  const key = target ? wsKeyOf(target) : "";
                  const current = target ? tileWorkspaceId(assignment, target) : undefined;
                  // A terminal tile can also move to another device, or be handed
                  // over to another agent or account (see sessionMove.ts).
                  const session = !!target && isSessionTile(target);
                  const devicesTo = session ? moveTargets(target.id) : [];
                  return <>
                  {session ? <div className="menu-head-title">Workspace</div> : null}
                  {workspaces.map((w) => {
                    const Icon = workspaceIcon(w.icon);
                    return <button
                      key={w.id}
                      className={`menu-item ${current === w.id ? "menu-item-on" : ""}`}
                      onClick={() => {
                        if (key) assignSession(key, w.id);
                        setMoveFor(null);
                      }}
                    >
                      {/* Same icon and color as the workspace tab. */}
                      <Icon size={14} className="ws-tab-icon" style={w.color ? { color: w.color } : undefined} aria-hidden="true" />
                      {w.name}
                    </button>;
                  })}
                  {devicesTo.length ? <div className="menu-head-title tile-move-devices">Device</div> : null}
                  {devicesTo.map((device) => (
                    <button
                      key={device.id}
                      className="menu-item"
                      title={`Move this session to ${device.name}`}
                      onClick={() => {
                        setMoveDevice({ tileId: moveFor.id, deviceId: device.id });
                        setMoveFor(null);
                      }}
                    >
                      <DeviceIcon device={device} size={14} />
                      {device.name}
                    </button>
                  ))}
                  {session ? <div className="menu-head-title tile-move-devices">Hand over</div> : null}
                  {session ? (
                    <button
                      className="menu-item"
                      title="Continue this session in another agent or under another account, here or on another device"
                      onClick={() => {
                        setMoveDevice({ tileId: moveFor.id });
                        setMoveFor(null);
                      }}
                    >
                      <ArrowRightLeft size={14} aria-hidden="true" />
                      Agent or account…
                    </button>
                  ) : null}
                  </>;
                })()}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
