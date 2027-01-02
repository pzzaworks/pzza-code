import { Switch } from "../ui/Switch";
import { registerAppControlHandler, registerAppControlState } from "../appControlRuntime";
import { AsyncButton } from "../ui/AsyncButton";
import { notify } from "../state/notifications";
import { Modal } from "../ui/Modal";
import { DEFAULT_PROJECT_ROOT, bindProjectOperations, hasUnresolvedProjectSync, leftAlone, openDeviceAccessSetup, summarizeProjectSync, updateProjectSyncPreferences, useProjectSyncPreferences, useProjectSyncView } from "../state/projectSync";
import { hasUnsavedEditors } from "../editorChanges";
import { syncSkips, syncSteps } from "../appControlConfirmations";
import { DeviceIcon } from "../ui/DeviceIcon";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronRight, Copy, Download, Folder, FolderPlus, FolderSync, KeyRound, ListChecks, Loader2, Minus, RefreshCw, X } from "lucide-react";
import { useStore } from "../state/store";
import { THIS_MAC, type Device } from "../devices";
import { PathField } from "../ui/PathField";
import { Select } from "../ui/Select";
import { clonePolicy, clonesOnto, copyChosen, deviceAccessNotice, withClonePolicy, withCopyTo, type DeviceAccessNotice } from "../projectSettings";
import {
  listDir,
  scanProjects,
  syncProjects,
  cancelProjectSync,
  createProjectsRoot,
  type DeviceClonePolicy,
  type SyncOptions,
  type SyncScope,
  type ProjectDeviceRef,
  type ProjectRepo,
  type ProjectScan,
  type ProjectScanProgress,
  type EnvSyncResult,
  type ProjectSync,
  type ProjectSyncResult,
} from "../serverApi";
import { visibleInterval } from "../visibility";

function ScanProgress({ progress }: { progress: ProjectScanProgress | null }) {
  const [started] = useState(() => Date.now());
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => visibleInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000), [started]);
  const failed = progress?.finished.filter((device) => device.error).length ?? 0;
  return (
    <div className="pj-scan-status" role="status">
      <Loader2 size={14} className="sw-spin" />
      <span>Scanning{progress ? ` · ${progress.completed}/${progress.total} devices · ${progress.repos} ${progress.repos === 1 ? "repository" : "repositories"}` : " · connecting…"}{failed ? ` · ${failed} failed` : ""}</span>
      <span className="pj-scan-time">{elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`}</span>
    </div>
  );
}

// Project sync dashboard. One card per git repo found under the projects root
// on ANY device; inside it one line per device: what is checked out, how far
// from origin, what is uncommitted, and whether the .env files match across
// devices. "Sync all" clones what is missing, stashes local edits, updates
// every repo to remote development when it exists, otherwise remote main, and
// copies the newest env files around. Preserved work remains recoverable from
// the detailed Sync outcome on the same lines.

const toRef = (d: Device): ProjectDeviceRef => ({
  id: d.id,
  name: d.name,
  host: d.id === THIS_MAC.id ? "" : d.user ? `${d.user}@${d.host}` : d.host,
});

type Filter = "all" | "attention";

// synced: same hash everywhere the repo exists. differs: hashes disagree.
// partial: some device with the repo lacks the file. single: only one device
// has the repo, so there is nothing to compare against yet.
type EnvState = "synced" | "differs" | "partial" | "single";

interface EnvStatus {
  name: string;
  state: EnvState;
  hashes: Map<string, string>; // deviceId -> hash
}

interface Row {
  projectId: string;
  rel: string;
  origin: string | null;
  origins: string[];
  defaultBranch: string | null;
  byDevice: Map<string, ProjectRepo>;
  duplicates: Map<string, ProjectRepo[]>;
  canClone: boolean;
  cloneBlocks: Map<string, string>;
  envs: EnvStatus[];
  attention: boolean;
}

interface ProjectFolder {
  name: string;
  path: string;
  folders: Map<string, ProjectFolder>;
  rows: Row[];
  count: number;
}

function projectTree(rows: Row[]): ProjectFolder {
  const root: ProjectFolder = { name: "", path: "", folders: new Map(), rows: [], count: rows.length };
  for (const row of rows) {
    const segments = row.rel.split("/").slice(0, -1);
    let parent = root;
    for (const name of segments) {
      let folder = parent.folders.get(name);
      if (!folder) {
        folder = { name, path: `${parent.path}/${name}`, folders: new Map(), rows: [], count: 0 };
        parent.folders.set(name, folder);
      }
      folder.count++;
      parent = folder;
    }
    parent.rows.push(row);
  }
  return root;
}

function folderRows(folder: ProjectFolder): Row[] {
  return [...folder.rows, ...[...folder.folders.values()].flatMap(folderRows)];
}

function ProjectTree({ folder, renderRow, renderFolderCheck, expanded, onExpand }: { folder: ProjectFolder; renderRow: (row: Row) => ReactNode; renderFolderCheck?: (folder: ProjectFolder) => ReactNode; expanded: Set<string>; onExpand: (path: string, open: boolean) => void }) {
  return <>
    {[...folder.folders.values()].sort((a, b) => a.name.localeCompare(b.name)).map((child) => (
      <details className="pj-folder" key={child.path} open={expanded.has(child.path)} onToggle={event => { if (event.target === event.currentTarget) onExpand(child.path, event.currentTarget.open); }}>
        <summary>{renderFolderCheck?.(child)}<ChevronRight size={13} className="pj-chev" /><Folder size={14} /><span>{child.name}</span><small>{child.count}</small></summary>
        <div className="pj-folder-content"><ProjectTree folder={child} renderRow={renderRow} renderFolderCheck={renderFolderCheck} expanded={expanded} onExpand={onExpand} /></div>
      </details>
    ))}
    {folder.rows.map(renderRow)}
  </>;
}

// A selection checkbox that shows "some" for a partly selected folder. Its
// click is its own: it never toggles the card or folder it sits in.
function SelectCheck({ chosen, total, label, title, onChange }: { chosen: number; total: number; label: string; title?: string; onChange: () => void }) {
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => { if (box.current) box.current.indeterminate = chosen > 0 && chosen < total; }, [chosen, total]);
  return <input ref={box} type="checkbox" className="pj-check" checked={total > 0 && chosen === total} disabled={total === 0}
    aria-label={label} title={title} onClick={event => event.stopPropagation()} onChange={onChange} />;
}

function groupProjects(scan: ProjectScan): Map<string, Map<string, ProjectRepo[]>> {
  const groups = new Map<string, Map<string, ProjectRepo[]>>();
  for (const device of scan.devices) {
    for (const repo of device.repos) {
      let group = groups.get(repo.projectId);
      if (!group) groups.set(repo.projectId, (group = new Map()));
      const copies = group.get(device.id) ?? [];
      copies.push(repo);
      group.set(device.id, copies);
    }
  }
  return groups;
}

// Migrate stored path overrides once their repositories have been identified.
// Restrictions from every copy survive, including paths shared by distinct projects.
function migrateRepoOptions(options: SyncOptions, scan: ProjectScan): SyncOptions {
  const repos = { ...options.repos };
  const consumed = new Set<string>();
  const groups = groupProjects(scan);
  for (const [projectId, members] of groups) {
    const paths = new Set([...members.values()].flat().map((repo) => repo.rel));
    for (const repo of [...members.values()].flat()) {
      if (repo.originalProjectId) paths.add(repo.originalProjectId);
    }
    const overrides = [options.repos[projectId]];
    for (const path of paths) {
      if (path === projectId || groups.has(path) || !Object.hasOwn(options.repos, path)) continue;
      overrides.push(options.repos[path]);
      consumed.add(path);
    }
    const present = overrides.filter((value) => value !== undefined);
    if (present.length) {
      const copyTo = [...new Set(present.flatMap((value) => value.copyTo ?? []))];
      repos[projectId] = {
        enabled: present.every((value) => value.enabled !== false),
        env: present.every((value) => value.env !== false),
        ...(copyTo.length ? { copyTo } : {}),
      };
    }
  }
  if (consumed.size === 0) return options;
  for (const path of consumed) delete repos[path];
  return { ...options, repos };
}

function buildRows(scan: ProjectScan, options: SyncOptions, excludedDevices: string[]): Row[] {
  const okDevices = scan.devices.filter((d) => !d.error);
  const rows: Row[] = [];
  for (const [projectId, members] of groupProjects(scan)) {
    const byDevice = new Map([...members].map(([id, copies]) => [id, copies[0]]));
    const duplicates = new Map([...members].filter(([, copies]) => copies.length > 1));
    const present = [...members.values()].flat();
    const source = [...members].find(([id, copies]) => copies.length === 1 &&
      !excludedDevices.includes(id) && okDevices.some((device) => device.id === id),
    )?.[1][0];
    const rel = (source ?? present[0]).rel;
    const origin = source?.canonicalOrigin ?? source?.origin ?? present.find((repo) => repo.origin)?.origin ?? null;
    const canClone = Boolean(source && projectId.startsWith("origin:"));
    const origins = [...new Set(present.map((r) => r.origin).filter((o): o is string => Boolean(o)))];
    const defaultBranch = present.find((r) => r.defaultBranch)?.defaultBranch ?? null;

    const envNames = new Set<string>();
    for (const r of present) for (const e of r.envs) envNames.add(e.name);
    const envs: EnvStatus[] = [...envNames].sort().map((name) => {
      const hashes = new Map<string, string>();
      for (const [id, r] of byDevice) {
        if (duplicates.has(id)) continue;
        const e = r.envs.find((x) => x.name === name);
        if (e) hashes.set(id, e.hash);
      }
      const distinct = new Set(hashes.values());
      const state: EnvState =
        byDevice.size < 2
          ? "single"
          : hashes.size < byDevice.size
            ? "partial"
            : distinct.size > 1
              ? "differs"
              : "synced";
      return { name, state, hashes };
    });

    // Disabled devices are visible for context, but their state cannot make an
    // enabled Sync operation actionable. Modified, behind, missing, and env-drift
    // states are handled by the default preservation-first policy rather than
    // shown as errors before Sync has had a chance to resolve them.
    const activeDeviceIds = new Set(okDevices.filter((device) => !excludedDevices.includes(device.id)).map((device) => device.id));
    const activeDuplicates = [...duplicates.keys()].some((id) => activeDeviceIds.has(id));
    const enabled = options.repos[projectId]?.enabled !== false;
    rows.push({
      projectId,
      rel,
      origin,
      origins,
      defaultBranch,
      byDevice,
      duplicates,
      canClone,
      cloneBlocks: new Map(),
      envs,
      attention: enabled && activeDuplicates,
    });
  }
  for (const device of okDevices) {
    if (excludedDevices.includes(device.id)) continue;
    const targets = new Map<string, Row[]>();
    for (const row of rows) {
      if (!row.canClone || row.byDevice.has(device.id) || !clonesOnto(options, row.projectId, device.id)) continue;
      const conflict = device.repos.find((repo) => repo.rel === row.rel && repo.projectId !== row.projectId);
      if (conflict) {
        row.cloneBlocks.set(device.id, `clone blocked: ${row.rel} belongs to another project`);
        row.attention = true;
        continue;
      }
      const planned = targets.get(row.rel) ?? [];
      planned.push(row);
      targets.set(row.rel, planned);
    }
    for (const [path, planned] of targets) {
      if (planned.length < 2) continue;
      for (const row of planned) {
        row.cloneBlocks.set(device.id, `clone blocked: multiple projects need ${path}`);
        row.attention = true;
      }
    }
  }
  return rows.sort((a, b) => a.rel.localeCompare(b.rel));
}

function ago(ts: number): string {
  if (!ts) return "";
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return `${Math.floor(d / 30)}mo ago`;
}

type Tone = "ok" | "warn" | "bad" | "dim" | "acc";

function Badge({ tone, title, children }: { tone: Tone; title: string; children: string }) {
  return (
    <span className={`pj-badge pj-${tone}`} title={title}>
      {children}
    </span>
  );
}

const ENV_LABEL: Record<EnvState, string> = {
  synced: "in sync",
  differs: "differs",
  partial: "partial",
  single: "only here",
};

function EnvChips({ envs, devices }: { envs: EnvStatus[]; devices: ProjectDeviceRef[] }) {
  if (envs.length === 0) return null;
  const nameOf = (id: string) => devices.find((d) => d.id === id)?.name ?? id;
  return (
    <span className="pj-envs">
      {envs.map((e) => {
        const missingOn = devices.filter((d) => !e.hashes.has(d.id)).map((d) => nameOf(d.id));
        const title =
          e.state === "synced"
            ? "same content on every device"
            : e.state === "differs"
              ? "content differs between devices"
              : e.state === "partial"
                ? `missing on ${missingOn.join(", ")}`
                : "the repo exists on one device only";
        return (
          <span key={e.name} className={`pj-env pj-env-${e.state}`} title={title}>
            {e.name}
            <span className="pj-env-state">{ENV_LABEL[e.state]}</span>
          </span>
        );
      })}
    </span>
  );
}

// One device's line inside a project card.
function DeviceLine({
  device,
  repo,
  displayRel,
  defaultBranch,
  result,
  envResults,
  deviceError,
  duplicates,
  canClone,
  cloneBlock,
  onSkipClone,
  copy,
}: {
  device: ProjectDeviceRef;
  repo: ProjectRepo | undefined;
  displayRel: string;
  defaultBranch: string | null;
  result: ProjectSyncResult | undefined;
  envResults: EnvSyncResult[];
  deviceError: string | null;
  duplicates: ProjectRepo[] | undefined;
  canClone: boolean;
  cloneBlock: string | undefined;
  onSkipClone?: () => void;
  // Where this device takes missing projects from: automatically (every
  // project, cloning on) or by an explicit per-project choice.
  copy: { automatic: boolean; chosen: boolean; policy: DeviceClonePolicy; onToggle: () => void };
}) {
  const outcome =
    result || envResults.length ? (
      <span className="pj-outcomes">
        {result ? (
          <span className={`pj-outcome pj-out-${result.status}`} title={result.detail || result.status}>
            {result.status}
            {result.detail ? <span className="pj-outcome-detail">{result.detail}</span> : null}
          </span>
        ) : null}
        {envResults.map((e) => (
          <span
            key={e.name}
            className={`pj-outcome pj-out-${e.status === "copied" ? "updated" : "failed"}`}
            title={e.status === "copied" ? `${e.name} copied from ${e.from}` : `${e.name}: ${e.detail}`}
          >
            {e.name}
            <span className="pj-outcome-detail">{e.status === "copied" ? `← ${e.from}` : e.detail}</span>
          </span>
        ))}
      </span>
    ) : null;

  let body: ReactNode;
  if (deviceError) {
    body = (
      <span className="pj-missing" title={deviceError}>
        unreachable
      </span>
    );
  } else if (duplicates) {
    body = (
      <span className="pj-bad" title="Sync skips this device until only one copy of this project remains under the root">
        duplicate copies: {duplicates.map((copy) => copy.rel).join(", ")} · sync blocked
      </span>
    );
  } else if (!repo && cloneBlock) {
    body = (
      <span className="pj-bad-wrap">
        <span className="pj-bad">{cloneBlock}</span>
        {onSkipClone ? (
          <button
            type="button"
            className="btn btn-sm"
            title="Exclude this project from sync so the blocked clone is skipped. Re-enable it from the row switch anytime."
            onClick={onSkipClone}
          >
            Exclude project
          </button>
        ) : null}
      </span>
    );
  } else if (!repo) {
    const hint = !canClone ? "no unambiguous source to clone"
      : copy.automatic || copy.chosen ? "sync will clone it"
        : copy.policy === "chosen" ? "not chosen for this device" : "cloning is off";
    body = (
      <span className="pj-bad-wrap">
        <span className="pj-missing">
          missing<span className="pj-missing-hint">{hint}</span>
        </span>
        {/* The choice only matters where cloning is not automatic. */}
        {canClone && !copy.automatic ? (
          <button
            type="button"
            className="btn btn-sm pj-copy-choice"
            title={copy.chosen ? `Stop copying this project to ${device.name}` : `Clone this project onto ${device.name} on the next sync`}
            onClick={copy.onToggle}
          >
            {copy.chosen ? "Don't copy" : `Copy to ${device.name}`}
          </button>
        ) : null}
      </span>
    );
  } else {
    const detached = repo.branch === "HEAD";
    const off = !detached && defaultBranch !== null && repo.branch !== null && repo.branch !== defaultBranch;
    const level = repo.ahead !== null && !repo.ahead && !repo.behind;
    body = (
      <>
        <span
          className={`pj-branch ${detached ? "pj-dim" : off ? "pj-warn" : "pj-acc"}`}
          title={detached ? "detached HEAD" : off ? `Sync switches this to ${defaultBranch}` : "On the branch Sync uses"}
        >
          {detached ? "detached" : (repo.branch ?? "?")}
        </span>
        {repo.head ? <span className="pj-sha">{repo.head}</span> : null}
        <span className="pj-badges">
          {repo.modified > 0 ? <Badge tone="warn" title="tracked files with uncommitted changes">{`${repo.modified} modified`}</Badge> : null}
          {repo.untracked > 0 ? <Badge tone="dim" title="files git does not track yet (not committed, not ignored)">{`${repo.untracked} untracked`}</Badge> : null}
          {repo.ahead !== null && repo.ahead > 0 ? <Badge tone="acc" title="commits ahead of upstream">{`↑${repo.ahead} ahead`}</Badge> : null}
          {repo.behind !== null && repo.behind > 0 ? <Badge tone="bad" title="commits behind upstream">{`↓${repo.behind} behind`}</Badge> : null}
          {repo.ahead === null && !detached ? <Badge tone="dim" title="no upstream branch">no upstream</Badge> : null}
          {repo.stashes > 0 ? <Badge tone="dim" title="stash entries">{`stash ${repo.stashes}`}</Badge> : null}
          {repo.modified === 0 && repo.untracked === 0 && level ? (
            <Badge tone="ok" title="clean and level with upstream">clean</Badge>
          ) : null}
        </span>
      </>
    );
  }

  return (
    <div className="pj-line">
      <span className="pj-line-device"><DeviceIcon host={device.host} />{device.name}</span>
      <span className="pj-line-body">
        {repo && repo.rel !== displayRel ? (
          <span className="pj-line-path" title={`On this device the repo lives at ${repo.rel}`}>
            {repo.rel}
          </span>
        ) : null}
        {body}
      </span>
      {outcome}
    </div>
  );
}

function RowDetails({ row, devices }: { row: Row; devices: ProjectDeviceRef[] }) {
  return (
    <div className="pj-details">
      <div className="pj-detail-line">
        <span className="pj-k">origin</span>
        <span className="pj-v">
          {row.origins.length === 0
            ? "no origin remote (cannot be cloned elsewhere)"
            : row.origins.length === 1
              ? row.origin
              : `${row.origins.join("  ·  ")}  (remote differs between devices, clones use the first)`}
        </span>
      </div>
      <div className="pj-detail-line">
        <span className="pj-k">syncs to</span>
        <span className="pj-v">{row.defaultBranch ?? "neither remote development nor main is known; Sync will report this repository"}</span>
      </div>
      {devices.map((d) => {
        const r = row.byDevice.get(d.id);
        if (!r) return null;
        return (
          <div key={d.id} className="pj-detail-line">
            <span className="pj-k"><DeviceIcon host={d.host} />{d.name}</span>
            <span className="pj-v">
              {r.lastCommitTs ? `last commit ${ago(r.lastCommitTs)}` : "no commits"}
              {r.envs.length ? ` · ${r.envs.map((e) => `${e.name} ${e.hash.slice(0, 7)}`).join(", ")}` : " · no env files"}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function ProjectCard({
  row,
  devices,
  scan,
  open,
  onToggle,
  resultFor,
  envsFor,
  enabled,
  envOn,
  envsGlobal,
  onSetRepo,
  options,
  onSetCopy,
  selection,
}: {
  row: Row;
  devices: ProjectDeviceRef[];
  scan: ProjectScan | null;
  open: boolean;
  onToggle: () => void;
  resultFor: (deviceId: string, projectId: string) => ProjectSyncResult | undefined;
  envsFor: (deviceId: string, projectId: string) => EnvSyncResult[];
  enabled: boolean;
  envOn: boolean;
  envsGlobal: boolean;
  onSetRepo: (patch: { enabled?: boolean; env?: boolean }) => void;
  options: SyncOptions;
  onSetCopy: (deviceId: string, chosen: boolean) => void;
  // Present in selection mode; `block` says why this project cannot be copied.
  selection?: { selected: boolean; block: string | null; onToggle: () => void };
}) {
  const errorOf = (id: string) => scan?.devices.find((d) => d.id === id)?.error ?? null;
  const slash = row.rel.lastIndexOf("/");
  const name = row.rel.slice(slash + 1);
  // What Sync could not simply bring up to date says so without opening the project.
  const notes = open || !enabled ? [] : devices.flatMap((device) => {
    const result = resultFor(device.id, row.projectId);
    return result?.detail && (leftAlone(result) || ["failed", "dirty", "stashed"].includes(result.status)) ? [{ device, result }] : [];
  });
  return (
    <div className={`pj-card ${enabled ? "" : "pj-card-off"}`}>
      <div className="pj-card-head" role="button" tabIndex={0} aria-expanded={open} onClick={onToggle} onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onToggle(); }
      }}>
        {selection ? (
          <SelectCheck chosen={selection.selected && !selection.block ? 1 : 0} total={selection.block ? 0 : 1}
            label={`Select ${name}`} title={selection.block ?? undefined} onChange={selection.onToggle} />
        ) : null}
        <ChevronRight size={13} className={`muted-icon pj-chev ${open ? "flip" : ""}`} />
        <span className="pj-rel" title={row.rel}>
          {name}
        </span>
        <EnvChips envs={row.envs} devices={devices.filter((d) => row.byDevice.has(d.id))} />
        <span className="pj-card-switches">
          {row.envs.length > 0 && envsGlobal ? (
            <span className="pj-switch-wrap" title={envOn ? "Env files sync for this project" : "Env files are left alone for this project"}>
              <span className="pj-switch-label">Env files</span>
              <Switch small on={envOn && enabled} onToggle={() => onSetRepo({ env: !envOn })} title="Sync env files for this project" />
            </span>
          ) : null}
          <span className="pj-switch-wrap" title={enabled ? "Included in sync" : "Excluded from sync"}>
            <span className="pj-switch-label">Sync</span>
            <Switch small on={enabled} onToggle={() => onSetRepo({ enabled: !enabled })} title="Include this project in sync" />
          </span>
        </span>
        {notes.length ? <span className="pj-notes">
          {notes.map(({ device, result }) => <span key={device.id} className={`pj-row-note pj-out-${leftAlone(result) ? "left" : result.status}`} title={result.detail}>
            <b>{device.name}</b> {result.detail}
          </span>)}
        </span> : null}
      </div>
      {open ? <><div className="pj-lines">
        {devices.map((d) => (
          <DeviceLine
            key={d.id}
            device={d}
            repo={row.byDevice.get(d.id)}
            displayRel={row.rel}
            defaultBranch={row.defaultBranch}
            result={resultFor(d.id, row.projectId)}
            envResults={envsFor(d.id, row.projectId)}
            deviceError={errorOf(d.id)}
            duplicates={row.duplicates.get(d.id)}
            canClone={row.canClone}
            cloneBlock={row.cloneBlocks.get(d.id)}
            onSkipClone={row.cloneBlocks.get(d.id) ? () => onSetRepo({ enabled: false }) : undefined}
            copy={{
              automatic: options.cloneMissing && clonePolicy(options, d.id) === "all",
              chosen: copyChosen(options, row.projectId, d.id),
              policy: clonePolicy(options, d.id),
              onToggle: () => onSetCopy(d.id, !copyChosen(options, row.projectId, d.id)),
            }}
          />
        ))}
      </div>
      <RowDetails row={row} devices={devices} /></> : null}
    </div>
  );
}

// Turn an agent/network failure into something a person can act on.
function explainError(msg: string): string {
  if (/unauthorized/i.test(msg)) {
    return "The agent rejected the request (token mismatch). Reload the app to pick up the agent's current token.";
  }
  if (/not found/i.test(msg)) {
    return "The running agent is older than the app and has no project sync yet. Restart the agent.";
  }
  if (/failed to fetch|networkerror|load failed/i.test(msg)) return "Cannot reach the agent. Is it running?";
  return msg;
}

interface ProjectsMenuProps {
  active?: boolean;
  page?: "repositories" | "preferences";
  syncRequest?: number;
  onSyncingChange?: (syncing: boolean) => void;
}

export function ProjectsMenu({ active = true, page = "repositories", syncRequest = 0, onSyncingChange }: ProjectsMenuProps) {
  const devices = useStore((s) => s.activeDevices);
  const refs = useMemo(() => devices.map(toRef), [devices]);

  const root = useProjectSyncPreferences(state => state.root);
  const [scan, setScan] = useState<ProjectScan | null>(null);
  const [sync, setSync] = useState<ProjectSync | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState<ProjectScanProgress | null>(null);
  const scanController = useRef<AbortController | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [confirmSync, setConfirmSync] = useState(false);
  const syncInFlight = useRef(false);
  const handledRequest = useRef(0);
  const [cancelling, setCancelling] = useState(false);
  const syncOperation = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const expandFolder = (path: string, expanded: boolean) => setExpandedFolders(current => {
    if (current.has(path) === expanded) return current;
    const next = new Set(current); if (expanded) next.add(path); else next.delete(path); return next;
  });
  const opts = useProjectSyncPreferences(state => state.options);
  const devicesOff = useProjectSyncPreferences(state => state.devicesOff);
  const [excludeText, setExcludeText] = useState(() => opts.envExclude.join(", "));
  // Selection mode: projects picked for "Copy now", and the device they go to.
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [copyTarget, setCopyTarget] = useState("");
  // What the running sync is limited to, for its status line.
  const [copying, setCopying] = useState<{ count: number; device: string } | null>(null);
  const [creatingRoot, setCreatingRoot] = useState<string | null>(null);
  const [settingUp, setSettingUp] = useState<string | null>(null);

  useEffect(() => { onSyncingChange?.(syncing); }, [syncing, onSyncingChange]);
  // Each device page shows its own part of the last scan and sync.
  useEffect(() => { useProjectSyncView.setState({ scan, sync, scanning, syncing }); }, [scan, sync, scanning, syncing]);

  const patchOpts = (patch: Partial<SyncOptions>) => updateProjectSyncPreferences({ options: { ...opts, ...patch } });
  const setCopy = (projectIds: string[], deviceId: string, chosen: boolean) =>
    updateProjectSyncPreferences({ options: withCopyTo(useProjectSyncPreferences.getState().options, projectIds, deviceId, chosen) });
  const setPolicy = (deviceId: string, policy: DeviceClonePolicy) =>
    updateProjectSyncPreferences({ options: withClonePolicy(useProjectSyncPreferences.getState().options, deviceId, policy) });
  const setRepo = (projectId: string, patch: { enabled?: boolean; env?: boolean }) =>
    patchOpts({ repos: { ...opts.repos, [projectId]: { ...(opts.repos[projectId] ?? { enabled: true, env: true }), ...patch } } });
  const toggleDevice = (id: string) => updateProjectSyncPreferences({ devicesOff: devicesOff.includes(id) ? devicesOff.filter(value => value !== id) : [...devicesOff, id] });
  useEffect(() => { setExcludeText(opts.envExclude.join(", ")); }, [opts.envExclude]);
  const syncRefs = refs.filter((r) => !devicesOff.includes(r.id));

  const runScan = useCallback(async () => {
    scanController.current?.abort();
    const controller = new AbortController();
    scanController.current = controller;
    setScanning(true);
    setScan(null);
    setScanProgress(null);
    setError(null);
    try {
      const result = await scanProjects(root, refs, (progress) => {
        if (!controller.signal.aborted) setScanProgress(progress);
      }, controller.signal);
      if (!controller.signal.aborted) setScan(result);
      return !controller.signal.aborted;
    } catch (e) {
      if (!controller.signal.aborted) setError(explainError(String((e as Error)?.message || e)));
      return false;
    } finally {
      if (!controller.signal.aborted) setScanning(false);
    }
  }, [root, refs]);

  // The sync panel stays mounted after its first open, retaining the operation
  // and results while hidden. Toolbar requests scan again before syncing.
  useEffect(() => {
    if (syncRequest > handledRequest.current) {
      handledRequest.current = syncRequest;
      setConfirmSync(true);
    }
    if (!syncInFlight.current) void runScan();
    return () => scanController.current?.abort();
  }, [runScan, syncRequest]);

  useEffect(() => {
    if (!scan) return;
    const current = useProjectSyncPreferences.getState().options;
    const next = migrateRepoOptions(current, scan);
    if (next !== current) updateProjectSyncPreferences({ options: next });
  }, [scan]);

  // The root is the same folder relative to home on every device, so a picked
  // absolute path is stored as ~/... using the browsed device's home.
  const pickRoot = async (path: string, host: string) => {
    let next = path;
    try {
      const home = (await listDir(undefined, host)).path.replace(/\/+$/, "");
      if (home && (path === home || path.startsWith(home + "/"))) next = "~" + path.slice(home.length);
    } catch {
      /* keep the absolute path */
    }
    if (!next.startsWith("~")) {
      setError("Pick a folder inside your home directory so the same path exists on every device.");
      return;
    }
    updateProjectSyncPreferences({ root: next });
  };

  // A scope limits the run to some projects on some devices (Copy now); every
  // enabled device is still sent so the agent can find origins and env files.
  const runSync = async (scope?: SyncScope) => {
    if (syncInFlight.current || scanning || !scan || syncRefs.length === 0) return false;
    syncInFlight.current = true;
    setSyncing(true);
    setError(null);
    setSync(null);
    try {
      if (hasUnsavedEditors()) throw new Error("Save your open editor changes before syncing.");
      setConfirmSync(false);
      // Read the saved options now: Copy now saves its choices right before this.
      const migrated = migrateRepoOptions(useProjectSyncPreferences.getState().options, scan);
      const operationId = crypto.randomUUID();
      syncOperation.current = operationId;
      const result = await syncProjects(root, syncRefs, migrated, operationId, scope);
      setSync(result);
      const summary = summarizeProjectSync(result);
      // The open Sync page shows a clean result inline; it is announced only
      // when nobody is looking at it. Problems are always announced.
      const view = viewRef.current;
      const inView = view.active && view.page === "repositories" && document.hasFocus();
      if (summary.needsAttention || !inView) notify({ category: "sync", event: summary.needsAttention ? "sync-error" : "sync-completed", title: summary.title, body: summary.body, target: { section: "sync" } });
      // Refresh so branches/behind counts reflect the new state. The sync itself
      // is over: should the devices or the folder change meanwhile, the effect
      // above stops this scan and starts its own.
      syncInFlight.current = false;
      await operationsRef.current.scan();
      return summary.complete;
    } catch (e) {
      notify({ category: "sync", event: "sync-error", title: "Sync failed", body: explainError(String((e as Error)?.message || e)), target: { section: "sync" } });
      setError(explainError(String((e as Error)?.message || e)));
      return false;
    } finally {
      syncOperation.current = null;
      setCancelling(false);
      syncInFlight.current = false;
      setSyncing(false);
    }
  };

  const createRoot = async (device: ProjectDeviceRef) => {
    if (scanning || syncing || creatingRoot) return;
    setCreatingRoot(device.id);
    setError(null);
    try {
      await createProjectsRoot(root, { id: device.id, name: device.name, host: device.host });
      await runScan();
    } catch (e) {
      setError(explainError(String((e as Error)?.message || e)));
    } finally {
      setCreatingRoot(null);
    }
  };

  // Opens a terminal tile on the device running the fixed setup for its
  // notice (install git, or install gh and sign git in). Settings closes so
  // the user can answer sudo and the browser sign-in there; the notice clears
  // on the next rescan once the device has what it needed.
  const startDeviceSetup = async (device: ProjectDeviceRef, notice: DeviceAccessNotice) => {
    if (settingUp) return;
    setSettingUp(device.id);
    setError(null);
    try {
      await openDeviceAccessSetup(device, notice);
    } catch (e) {
      setError(String((e as Error)?.message || e));
    } finally {
      setSettingUp(null);
    }
  };

  const cancelSync = async () => {
    if (!syncOperation.current || cancelling) return;
    setCancelling(true);
    try { await cancelProjectSync(syncOperation.current); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Cancellation failed"); setCancelling(false); }
  };

  const operationsRef = useRef({ scan: runScan, sync: runSync, cancel: cancelSync, snapshot: () => ({ scanning, syncing, error, scan, sync }) });
  operationsRef.current = { scan: runScan, sync: runSync, cancel: cancelSync, snapshot: () => ({ scanning, syncing, error, scan, sync }) };
  useEffect(() => bindProjectOperations({ scan: () => operationsRef.current.scan(), sync: () => operationsRef.current.sync(), cancel: () => operationsRef.current.cancel(), snapshot: () => operationsRef.current.snapshot() }), []);

  const rows = useMemo(() => scan
    ? buildRows(scan, migrateRepoOptions(opts, scan), devicesOff)
    : [], [scan, opts, devicesOff]);
  const enabledCount = rows.filter((row) => opts.repos[row.projectId]?.enabled !== false).length;
  const resultFor = (deviceId: string, projectId: string) =>
    sync?.devices.find((d) => d.id === deviceId)?.results.find((r) => r.projectId === projectId);
  const envsFor = (deviceId: string, projectId: string) =>
    sync?.devices.find((d) => d.id === deviceId)?.envs.filter((e) => e.projectId === projectId) ?? [];
  // A failed transfer and a dirty repo deliberately left in place are both
  // unresolved enabled work. Preserved stashes and recovery refs are successes.
  const unresolvedRow = (r: Row) =>
    opts.repos[r.projectId]?.enabled !== false && syncRefs.some(
      (d) => hasUnresolvedProjectSync(resultFor(d.id, r.projectId), envsFor(d.id, r.projectId)),
    );
  const needsAttention = (r: Row) => r.attention || unresolvedRow(r);
  const shown = filter === "attention" ? rows.filter(needsAttention) : rows;
  const tree = projectTree(shown);
  const attention = rows.filter(needsAttention).length;
  const viewRef = useRef({ active, page, rows, filter, open, expandedFolders });
  viewRef.current = { active, page, rows, filter, open, expandedFolders };
  useEffect(() => {
    const folders = () => [...new Set(viewRef.current.rows.flatMap(row => {
      const segments = row.rel.split("/").slice(0, -1);
      return segments.map((_, index) => "/" + segments.slice(0, index + 1).join("/"));
    }))];
    const snapshot = () => {
      const current = viewRef.current;
      return { available: current.active && current.page === "repositories", filter: current.filter, expandedFolders: [...current.expandedFolders], expandedProjects: [...current.open], folders: folders(), projects: current.rows.map(row => ({ id: row.projectId, path: row.rel })) };
    };
    const cleanups = [registerAppControlState("syncView", snapshot), registerAppControlHandler("get_sync_view", snapshot),
      registerAppControlHandler("set_sync_view", args => {
        const current = viewRef.current;
        if (!current.active || current.page !== "repositories") throw new Error("Open the Sync repositories page first.");
        const expanded = args.expandedFolders as string[] | undefined;
        const projects = args.expandedProjects as string[] | undefined;
        if (expanded?.some(path => !folders().includes(path))) throw new Error("Choose folder paths from get_sync_view.");
        if (projects?.some(id => !current.rows.some(row => row.projectId === id))) throw new Error("Choose project IDs from get_sync_view.");
        if (typeof args.filter === "string") setFilter(args.filter as Filter);
        if (expanded) setExpandedFolders(new Set(expanded));
        if (projects) setOpen(new Set(projects));
        return { configured: true };
      })];
    return () => cleanups.forEach(cleanup => cleanup());
  }, []);

  const busy = scanning || syncing;
  const toggle = (projectId: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(projectId)) n.delete(projectId);
      else n.add(projectId);
      return n;
    });

  const deviceStrip = scan?.devices ?? refs.map((r) => ({ ...r, error: null, rootMissing: false, root: null, repos: [] }));
  const rootName = root === "~" ? "home" : root.split("/").filter(Boolean).at(-1) ?? root;

  // Copy now targets: enabled devices the last scan reached, a remote one first.
  const copyTargets = syncRefs.filter((ref) => scan?.devices.some((d) => d.id === ref.id && !d.error));
  const target = copyTargets.find((ref) => ref.id === copyTarget) ?? copyTargets.find((ref) => ref.host) ?? copyTargets[0];
  // Why a project cannot be selected for copying, or null when it can.
  const copyBlock = (row: Row): string | null =>
    row.origins.length === 0 ? "no origin remote (cannot be cloned elsewhere)"
      : !row.canClone ? "no unambiguous source to clone"
        : opts.repos[row.projectId]?.enabled === false ? "sync is off for this project" : null;
  const selectableRows = rows.filter((row) => !copyBlock(row));
  const selectedRows = selectableRows.filter((row) => selected.has(row.projectId));
  const toCopy = target ? selectedRows.filter((row) => !row.byDevice.has(target.id) && !row.duplicates.has(target.id)) : [];
  const toggleSelected = (projectIds: string[], on: boolean) => setSelected((current) => {
    const next = new Set(current);
    for (const id of projectIds) if (on) next.add(id); else next.delete(id);
    return next;
  });
  const copyNow = async () => {
    if (!target || toCopy.length === 0) return;
    // Every selected project is chosen for the device, so it comes back if
    // removed there; only the ones missing now are cloned.
    setCopy(selectedRows.map((row) => row.projectId), target.id, true);
    setCopying({ count: toCopy.length, device: target.name });
    const done = await runSync({ projectIds: toCopy.map((row) => row.projectId), deviceIds: [target.id] });
    setCopying(null);
    if (done) setSelected(new Set());
  };

  return (
    <div className="settings-page pj">
      <div hidden={page !== "repositories"}>
      <section className="settings-section">
        <label className="settings-field">
          <span>Projects folder</span>
          <fieldset className="pj-root-field" disabled={busy}>
            <PathField value={root} mode="folder" hosts={refs.map((r) => ({ label: r.name, host: r.host }))}
              placeholder={DEFAULT_PROJECT_ROOT} title="Projects root: the same folder, relative to home, on every device"
              pickerTitle="Projects root" className="pj-root" onChange={(path, host) => void pickRoot(path, host)} />
          </fieldset>
        </label>
        <div className="settings-actions">
          <AsyncButton className={`btn btn-sm ${selecting ? "btn-on" : ""}`} onClick={() => { if (selecting) setSelected(new Set()); setSelecting(!selecting); }} loading={false} icon={ListChecks} iconSize={13}
            disabled={!scan && !selecting} aria-pressed={selecting} title="Choose projects to copy to a device">
            {selecting ? "Done" : "Select"}
          </AsyncButton>
          <AsyncButton className="btn btn-sm" onClick={() => void runScan()} loading={scanning} icon={RefreshCw} iconSize={13} disabled={busy} title="Rescan every device">
            Rescan
          </AsyncButton>
          <AsyncButton className="btn btn-sm btn-accent" onClick={() => setConfirmSync(true)} loading={syncing} icon={FolderSync} iconSize={13} disabled={busy || !scan || syncRefs.length < 1} title="Run sync with your saved preferences">
            Sync all
          </AsyncButton>
        </div>
      </section>

      <div className="pj-devices">
        {deviceStrip.map((d) => {
          // A fresh device without the projects folder is not a failure: Sync
          // creates the folder there before it copies the first project.
          const noRoot = !scanning && !d.error && Boolean(d.rootMissing);
          // Missing git, or no way to sign in to GitHub: the device row says so
          // and offers the setup that opens in a terminal tile there.
          const access = scan && !scanning ? deviceAccessNotice(d, scan, sync?.devices.find((item) => item.id === d.id)?.results) : null;
          return (
            <div
              key={d.id}
              className={`pj-device ${d.error ? "pj-device-err" : noRoot ? "pj-device-noroot" : ""} ${access ? "pj-device-access" : ""}`}
              title={d.error ?? (noRoot ? `${root} does not exist on ${d.name} yet. Sync creates it before copying projects there.` : `${d.host || "local"}${d.root ? ` · ${d.root}` : ""}`)}
            >
              <span className={`dot ${d.error ? "dot-down" : noRoot || access ? "dot-warn" : "dot-up"}`} />
              <span className="pj-device-name"><DeviceIcon host={d.host} />{d.name}</span>
              <span className="pj-device-n">
                {scanning
                  ? scanProgress?.finished.find((device) => device.id === d.id)?.error
                    ? "scan failed"
                    : scanProgress?.finished.some((device) => device.id === d.id) ? "checked" : "scanning…"
                  : d.error ? d.error : noRoot ? `no ${rootName} folder yet` : scan ? `${d.repos.length} ${d.repos.length === 1 ? "repository" : "repositories"}` : "not scanned"}
                {devicesOff.includes(d.id) ? " · sync off" : ""}
                {access && access.text !== d.error ? ` · ${access.text}` : ""}
              </span>
              {noRoot ? (
                <AsyncButton className="pj-device-action" loading={creatingRoot === d.id} icon={FolderPlus} iconSize={12}
                  disabled={busy || creatingRoot !== null} onClick={() => void createRoot(d)} title={`Create ${root} on ${d.name}`}>
                  Create folder
                </AsyncButton>
              ) : null}
              {access ? (
                <AsyncButton className="pj-device-action" loading={settingUp === d.id} icon={access.setup === "git" ? Download : KeyRound} iconSize={12}
                  disabled={settingUp !== null} onClick={() => void startDeviceSetup(d, access)} title={`Open a terminal on ${d.name} to ${access.setup === "git" ? "install git" : "set up GitHub"}`}>
                  {access.action}
                </AsyncButton>
              ) : null}
            </div>
          );
        })}
        <div className="ports-status-spacer" />
        <div className="pj-filter">
          <button className={`pj-filter-btn ${filter === "all" ? "on" : ""}`} onClick={() => setFilter("all")}>
            all <b>{rows.length}</b>
          </button>
          <button
            className={`pj-filter-btn ${filter === "attention" ? "on" : ""} ${attention ? "pj-filter-warn" : ""}`}
            onClick={() => setFilter("attention")}
          >
            attention <b>{attention}</b>
          </button>
        </div>
      </div>

      {error ? <div className="pj-error">{error}</div> : null}
      {syncing ? <div className="pj-scan-status" role="status"><span>{cancelling ? "Stopping after active repositories finish safely…" : copying ? `Copying ${copying.count} ${copying.count === 1 ? "project" : "projects"} to ${copying.device}…` : "Syncing projects…"}</span><button className="btn btn-sm" disabled={cancelling} onClick={() => void cancelSync()}>Cancel sync</button></div> : null}
      {sync && sync.devices.length > 0 ? (
        <div className="pj-summary">
          {sync.devices.map((d) => {
            const n = (s: string) => d.results.filter((r) => r.status === s).length;
            const envCopied = d.envs.filter((e) => e.status === "copied").length;
            const envFailed = d.envs.filter((e) => e.status === "failed").length;
            const parts = [
              ...(["cloned", "updated", "stashed", "current", "dirty", "failed"] as const).map((label) => ({
                label,
                count: n(label) + (label === "failed" ? envFailed : 0),
              })),
              { label: "left alone", count: d.results.filter(leftAlone).length },
              { label: "env copied", count: envCopied },
            ].filter((p) => p.count > 0);
            return (
              <span key={d.id} className="pj-summary-dev">
                <b><DeviceIcon host={refs.find((ref) => ref.id === d.id)?.host} />{d.name}</b>
                {d.error ? (
                  <span className="pj-bad">{d.error}</span>
                ) : parts.length === 0 ? (
                  <span className="muted">nothing to do</span>
                ) : (
                  parts.map((p) => (
                    <span key={p.label} className={`pj-sum pj-out-${p.label.split(" ")[0]}`}>
                      {p.count} {p.label}
                    </span>
                  ))
                )}
              </span>
            );
          })}
        </div>
      ) : null}

      <div className="pj-list">
        {scanning ? <ScanProgress key={root} progress={scanProgress} /> : null}
        {!scan ? null : shown.length === 0 && !scanning ? (
          <p className="settings-empty">
            {rows.length === 0 ? `No git repos under ${root} on any device.` : "Nothing needs attention."}
          </p>
        ) : (
          <ProjectTree folder={tree} expanded={expandedFolders} onExpand={expandFolder} renderFolderCheck={selecting ? (folder) => {
            const selectable = folderRows(folder).filter((row) => !copyBlock(row));
            const chosen = selectable.filter((row) => selected.has(row.projectId)).length;
            return <SelectCheck chosen={chosen} total={selectable.length} label={`Select every project in ${folder.name}`}
              title={selectable.length ? undefined : "Nothing here can be copied"}
              onChange={() => toggleSelected(selectable.map((row) => row.projectId), chosen < selectable.length)} />;
          } : undefined} renderRow={(row) => (
            <ProjectCard
              key={row.projectId}
              row={row}
              devices={refs}
              scan={scan}
              open={open.has(row.projectId)}
              onToggle={() => toggle(row.projectId)}
              resultFor={resultFor}
              envsFor={envsFor}
              enabled={opts.repos[row.projectId]?.enabled !== false}
              envOn={opts.repos[row.projectId]?.env !== false}
              envsGlobal={opts.syncEnvs}
              onSetRepo={(patch) => setRepo(row.projectId, patch)}
              options={opts}
              onSetCopy={(deviceId, chosen) => setCopy([row.projectId], deviceId, chosen)}
              selection={selecting ? {
                selected: selected.has(row.projectId),
                block: copyBlock(row),
                onToggle: () => toggleSelected([row.projectId], !selected.has(row.projectId)),
              } : undefined}
            />
          )} />
        )}
      </div>
      {selecting ? (
        <div className="pj-selectbar" role="toolbar" aria-label="Copy selected projects">
          {/* One click selects every project that can be copied, the next clears them. */}
          <label className="pj-selectbar-all" title={selectedRows.length < selectableRows.length ? "Select every project that can be copied" : "Clear the selection"}>
            <SelectCheck chosen={selectedRows.length} total={selectableRows.length} label="Select every project"
              onChange={() => toggleSelected(selectableRows.map((row) => row.projectId), selectedRows.length < selectableRows.length)} />
            <span className="pj-selectbar-count">{selectedRows.length === selectableRows.length && selectableRows.length > 0 ? `All ${selectableRows.length}` : `${selectedRows.length} of ${selectableRows.length}`} selected</span>
          </label>
          <Select className="pj-selectbar-device" value={target?.id ?? ""} onChange={setCopyTarget} disabled={busy || copyTargets.length === 0}
            placeholder="No device" ariaLabel="Copy to device"
            options={copyTargets.map((ref) => ({ value: ref.id, label: ref.name, sub: ref.host || "This device", icon: <DeviceIcon host={ref.host} /> }))} />
          {target && selectedRows.length > toCopy.length ? (
            <span className="pj-selectbar-note">{selectedRows.length - toCopy.length} already there</span>
          ) : null}
          <span className="ports-status-spacer" />
          <button type="button" className="btn btn-sm pj-selectbar-clear" disabled={selected.size === 0 || busy} onClick={() => setSelected(new Set())} aria-label="Clear the selection" title="Clear the selection"><X size={13} aria-hidden="true" /></button>
          <AsyncButton className="btn btn-sm btn-accent" loading={syncing && copying !== null} icon={Copy} iconSize={13}
            disabled={busy || !target || toCopy.length === 0} onClick={() => void copyNow()}
            title={target ? `Clone the selected projects onto ${target.name}, then copy their env files` : "No device to copy to"}>
            {toCopy.length > 0 ? `Copy ${toCopy.length} now` : "Copy now"}
          </AsyncButton>
        </div>
      ) : null}
      <p className="set-note pj-note">
        Sync clones the repositories a device is missing and brings the others up to the remote development branch, or to
        main where there is none. Nothing of yours is lost on the way: uncommitted edits are stashed and commits that are
        not on the remote are kept under a recovery ref first.
      </p>
      </div>
      <div hidden={page !== "preferences"}>
          <section className="settings-section">
            <h3>Devices in sync</h3>
            {refs.map((device) => {
              const included = !devicesOff.includes(device.id);
              return <div className="settings-row" key={device.id}>
                <div className="settings-row-copy"><span><DeviceIcon host={device.host} /> {device.name}</span><small>{device.host || "This device"}</small></div>
                {device.host ? (
                  <Select className="pj-policy" value={clonePolicy(opts, device.id)} disabled={!included} align="end"
                    ariaLabel={`Projects copied to ${device.name}`} title="Which missing projects Sync copies to this device"
                    onChange={(value) => { if (value === "all" || value === "chosen") setPolicy(device.id, value); }}
                    options={[{ value: "all", label: "Copy every project" }, { value: "chosen", label: "Only projects I choose" }]} />
                ) : null}
                <Switch on={included} onToggle={() => toggleDevice(device.id)} title={`Include ${device.name} in sync`} />
              </div>;
            })}
            <p className="set-note">A remote device gets every missing project, or only the ones you choose with Copy to on the Repositories page.</p>
          </section>
          <section className="settings-section">
            <h3>Update behavior</h3>
            <label className="settings-row">
              <span className="settings-row-copy">
                Clone missing projects
                <small>A repo found on one device is cloned onto the others</small>
              </span>
              <Switch on={opts.cloneMissing} onToggle={() => patchOpts({ cloneMissing: !opts.cloneMissing })} title="Clone missing projects" />
            </label>
            <label className="settings-row">
              <span className="settings-row-copy">
                Switch to the latest development or main
                <small>Uses development when the remote has it, otherwise main. Off keeps every checkout on its branch and only moves a main or development without edits forward.</small>
              </span>
              <Switch on={opts.switchToDefault} onToggle={() => patchOpts({ switchToDefault: !opts.switchToDefault })} title="Switch to the latest development or main" />
            </label>
            <label className="settings-row">
              <span className="settings-row-copy">
                Stash uncommitted changes
                <small>Tracked and untracked edits are retained; off leaves dirty repos alone</small>
              </span>
              <Switch on={opts.stashDirty} onToggle={() => patchOpts({ stashDirty: !opts.stashDirty })} title="Stash uncommitted changes" />
            </label>
          </section>
          <section className="settings-section">
            <h3>Environment files</h3>
            <label className="settings-row">
              <span className="settings-row-copy">
                Sync env files
                <small>Newest copies sync; replaced files stay in private Git-directory backups</small>
              </span>
              <Switch on={opts.syncEnvs} onToggle={() => patchOpts({ syncEnvs: !opts.syncEnvs })} title="Sync env files" />
            </label>
            <label className="settings-field">
              <span className="settings-row-copy">
                Never copy
                <small>File name patterns, comma separated, * matches anything</small>
              </span>
              <input
                className="input"
                value={excludeText}
                placeholder=".env.local, *.test"
                spellCheck={false}
                disabled={!opts.syncEnvs}
                onChange={(e) => setExcludeText(e.target.value)}
                onBlur={() =>
                  patchOpts({ envExclude: excludeText.split(",").map((x) => x.trim()).filter(Boolean) })
                }
              />
            </label>
          </section>
          <p className="set-note">Each repository has its own sync and environment switches on the Repositories page.</p>

      </div>
      <Modal open={confirmSync} onClose={() => setConfirmSync(false)} title={syncing ? "Sync in progress" : "Sync projects"} size="md" className="settings-dialog">
        {/* Laid out like the Sync preferences page it summarizes: sections, then one row per choice. */}
        <div className="settings-hub-content">
        <section className="settings-section">
          <h3>{scanning ? "Scanning devices…" : !scan ? "Not scanned yet" : enabledCount === rows.length ? `${enabledCount} ${enabledCount === 1 ? "project" : "projects"}` : `${enabledCount} of ${rows.length} projects`}</h3>
          <div className="sync-devices">
            <span title="The folder Sync looks in on every device"><Folder aria-hidden="true" /> {root}</span>
            {syncRefs.map((device) => <span key={device.id} title={device.host || "This device"}><DeviceIcon host={device.host} /> {device.name}</span>)}
          </div>
          {syncRefs.length ? null : <p className="set-note" role="alert">No device is in sync. Turn one on under Devices in sync in Preferences.</p>}
          {scanning ? <ScanProgress progress={scanProgress} /> : null}
          {syncing ? <p className="set-note" role="status">{cancelling ? "Stopping. Repositories mid-sync finish safely first." : "Cancel sync stops the rest. Repositories mid-sync finish safely."}</p> : null}
          {error ? <p className="set-note" role="alert">{error}</p> : null}
        </section>
        <section className="settings-section">
          <h3>What sync does</h3>
          <ul className="sync-steps">
            {syncSteps(opts).map((step) => (
              <li key={step.title} className={step.on ? "is-on" : undefined}>
                {step.on ? <Check size={15} aria-hidden="true" /> : <Minus size={15} aria-hidden="true" />}
                <span>{step.title}<small>{step.on ? step.detail : "Off in Preferences"}</small></span>
              </li>
            ))}
          </ul>
          <p className="set-note">{syncSkips(opts)}</p>
        </section>
        </div>
        <div className="settings-hub-content settings-dialog-actions">
        <div className="modal-actions">
          <button className="btn" disabled={cancelling} onClick={() => syncing ? void cancelSync() : setConfirmSync(false)}>{syncing ? cancelling ? "Stopping…" : "Cancel sync" : "Cancel"}</button>
          {!scan && !scanning ? <AsyncButton className="btn" loading={scanning} icon={RefreshCw} onClick={() => void runScan()}>Retry scan</AsyncButton> : null}
          <AsyncButton className="btn btn-accent" loading={syncing} disabled={scanning || !scan || syncRefs.length === 0} icon={FolderSync} onClick={() => void runSync()}>Sync projects</AsyncButton>
        </div>
        </div>
      </Modal>
    </div>
  );
}
