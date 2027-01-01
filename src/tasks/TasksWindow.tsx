import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronRight, ListTodo, Plus, Search } from "lucide-react";
import { HubModal } from "../ui/HubModal";
import { useTaskLive } from "./taskLive";
import { candidateLive, columnOf, useTaskColumns } from "./taskView";
import { TASK_COLUMNS, type TaskColumn } from "./taskStatus";
import { candidateSettled, useTasks, useTasksUi, type Task } from "./taskStore";
import { AgentStack, DiffStat, StatusDot, TaskNotice, agentName, candidateSummary, phaseOrder, primaryCandidate, shortAgo, shortReason } from "./TaskParts";
import { useNow } from "../ui/useNow";
import { TaskComposer } from "./TaskForm";
import { TaskDetail } from "./TaskDetail";
import { chainSummary } from "./taskChain";
import "../ui/SplitWindow.css";
import "./Tasks.css";

// The Tasks window: every task on the left, grouped by where it stands
// (Needs you, Working, Review, Done), and beside it the picked task in full or
// the new-task form. Opened without a pick it shows the most urgent task, and
// with no tasks yet it opens on the form.

const FILTER_FROM = 7;
const SECTION_ORDER: readonly TaskColumn[] = ["needs-you", "working", "review", "done"];

export function TasksWindow() {
  const view = useTasksUi((state) => state.view);
  const tasks = useTasks((state) => state.tasks);
  const columns = useTaskColumns();
  const wanted = view.kind === "task" ? view.taskId : view.kind === "new" ? view.retryOf?.taskId : undefined;
  const known = wanted === undefined || tasks.some((task) => task.id === wanted);
  // A task removed while it was open (cleared, or gone) goes back to the list.
  useEffect(() => { if (!known) useTasksUi.getState().go({ kind: "list" }); }, [known]);
  const picked = known && view.kind === "task" ? view : undefined;
  // The task shown without a pick stays while its state changes, so it never swaps under the reader.
  const [urgent] = useState(() => SECTION_ORDER.flatMap((column) => columns[column])[0]?.id);
  const shown = picked ? tasks.find((task) => task.id === picked.taskId)
    : view.kind === "new" && known ? undefined : tasks.find((task) => task.id === urgent) ?? tasks[0];
  return (
    <HubModal onClose={() => useTasksUi.getState().close()} title="Tasks" icon={ListTodo} className="sw-modal task-window">
      <div className="sw">
        {tasks.length ? <Rail columns={columns} selected={shown?.id} shown={view.kind === "list"} /> : null}
        <section className="sw-main" aria-label={shown ? `Task: ${shown.title}` : "New task"}>
          {shown ? <TaskDetail key={shown.id} task={shown} follow={!!picked} candidateId={picked?.candidateId} stepIndex={picked?.step} />
            : <TaskComposer key={wanted ?? "new"} retryOf={wanted} />}
          <div className="sw-notice"><TaskNotice /></div>
        </section>
      </div>
    </HubModal>
  );
}

function Rail({ columns, selected, shown }: { columns: Record<TaskColumn, Task[]>; selected: string | undefined; shown: boolean }) {
  const count = useTasks((state) => state.tasks.length);
  const [query, setQuery] = useState("");
  const [doneOpen, setDoneOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const now = useNow(true, 15000);
  const words = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const matches = (task: Task) => words.every((word) => [task.title, task.prompt, task.base, task.repo, ...task.candidates.flatMap((candidate) => [candidate.branch, agentName(candidate)])].join(" ").toLowerCase().includes(word));
  const sections = SECTION_ORDER.flatMap((id) => {
    const column = TASK_COLUMNS.find((item) => item.id === id);
    const rows = columns[id].filter(matches);
    return column && rows.length ? [{ ...column, tasks: rows }] : [];
  });
  // Up and Down move between tasks, Home and End to the ends.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key) || !(event.target instanceof HTMLElement) || !event.target.matches(".sw-item")) return;
    const rows = [...(list.current?.querySelectorAll<HTMLElement>(".sw-item") ?? [])];
    const index = rows.indexOf(event.target);
    const target = event.key === "Home" ? rows[0] : event.key === "End" ? rows.at(-1) : rows[index + (event.key === "ArrowDown" ? 1 : -1)];
    if (!target) return;
    event.preventDefault();
    target.focus();
  };
  // Removes them from the list only: branches, worktrees and pull requests stay as they are.
  const clearDone = () => {
    for (const task of columns.done.filter((item) => item.candidates.every(candidateSettled))) useTasks.getState().removeTask(task.id);
  };
  return (
    <nav className={`sw-rail ${shown ? "is-shown" : ""}`} aria-label="Tasks">
      <div className="sw-rail-head">
        <button type="button" className={`btn ${selected ? "" : "btn-on"}`} onClick={() => useTasksUi.getState().go({ kind: "new" })}><Plus size={14} aria-hidden="true" />New task</button>
        {count >= FILTER_FROM ? (
          <label className="tw-filter">
            <Search size={13} aria-hidden="true" />
            <input type="search" value={query} placeholder="Name, branch or agent" aria-label="Filter tasks" onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); } }} />
          </label>
        ) : null}
      </div>
      <div className="sw-rail-list" ref={list} onKeyDown={onKeyDown}>
        {sections.map((section) => {
          const folded = section.id === "done" && !doneOpen && !words.length;
          return (
            <section key={section.id} className="sw-section" aria-label={section.label}>
              <div className="sw-section-title" title={section.hint}>
                {section.id === "done" ? (
                  <button type="button" aria-expanded={!folded} onClick={() => setDoneOpen(folded)}>
                    <ChevronRight size={12} className={`usage-agent-chevron ${folded ? "" : "is-open"}`} aria-hidden="true" />{section.label}
                  </button>
                ) : <span>{section.label}</span>}
                {section.id === "done" && !folded
                  ? <button type="button" title="Take finished tasks off the list. Branches, worktrees and pull requests stay." onClick={clearDone}>Clear</button>
                  : <span className="sw-section-count">{section.tasks.length}</span>}
              </div>
              {folded ? null : section.tasks.map((task) => <TaskRow key={task.id} task={task} now={now} selected={task.id === selected} />)}
            </section>
          );
        })}
        {!sections.length ? <p className="usage-empty">No tasks match.</p> : null}
      </div>
    </nav>
  );
}

function TaskRow({ task, now, selected }: { task: Task; now: number; selected: boolean }) {
  const live = useTaskLive((state) => state.live);
  const column = columnOf(task, live);
  const multiple = task.candidates.length > 1;
  const primary = primaryCandidate(task);
  // The most urgent attempt speaks for the row; a finished task speaks for its pick.
  const lead = column === "done" ? primary : [...task.candidates].sort((a, b) => phaseOrder(candidateLive(live, a).phase) - phaseOrder(candidateLive(live, b).phase))[0];
  const leadLive = candidateLive(live, lead);
  const summary = !multiple || task.winnerId ? candidateSummary(primary, candidateLive(live, primary)) : undefined;
  const changed = task.candidates.reduce((latest, candidate) => Math.max(latest, candidate.outcomeAt ?? candidate.lastActiveAt ?? candidate.startedAt), task.createdAt);
  const tone = leadLive.phase === "failed" ? "danger" : column;
  const reason = task.chain ? chainSummary(task.chain) : multiple && column !== "needs-you" ? `Race of ${task.candidates.length}` : shortReason(leadLive);
  return (
    <button type="button" className={`sw-item ${selected ? "is-selected" : ""}`} aria-current={selected || undefined} data-task-id={task.id}
      onClick={() => useTasksUi.getState().go({ kind: "task", taskId: task.id })}>
      <span className="tw-row-title">{task.title}</span>
      <span className="tw-row-state"><StatusDot tone={tone} live={leadLive.working} /><span>{reason}</span>
        <time dateTime={new Date(changed).toISOString()} title={new Date(changed).toLocaleString()}>{shortAgo(now - changed)}</time></span>
      <span className="tw-row-meta">
        <AgentStack candidates={task.candidates} size={12} />
        <span className="tw-row-repo" title={task.repo}>{task.repo.replace(/\/+$/, "").split("/").pop()}</span>
        {summary?.files ? <DiffStat added={summary.added} removed={summary.removed} /> : null}
      </span>
    </button>
  );
}
