import { CalendarClock, Ellipsis, Pencil, Play, Trash2 } from "lucide-react";
import { TaskMenu } from "../tasks/TaskParts";
import { Switch } from "../ui/Switch";
import { enableJob, removeJob, runJob, type Bot, type BotJob } from "./botApi";
import { useBotsUi } from "./botStore";
import { scheduleWords, sentence, untilWords } from "./botWords";

/** What a bot does on its own, and when. */
export function BotJobs({ bot, jobs, now, editing, onEdit, onRun, onRemoved }: {
  bot: Bot; jobs: readonly BotJob[]; now: number; editing: string | null; onEdit: (job: BotJob) => void; onRun: () => void; onRemoved: (id: string) => void;
}) {
  const { act } = useBotsUi.getState();
  return (
    <div className="bot-jobs">
      {jobs.length ? (
        <ul className="bot-lines">
          {jobs.map((job) => (
            <li key={job.id} className={`${job.enabled ? "" : "is-off"} ${editing === job.id ? "is-edited" : ""}`}>
              <Switch small on={job.enabled} title={job.enabled ? "Turn this job off" : "Turn this job on"} onToggle={() => void act(() => enableJob(job.id, !job.enabled))} />
              <button type="button" className="bot-line" title="Edit this job" onClick={() => onEdit(job)}><strong>{sentence(scheduleWords(job.when, now))}</strong><span>{job.prompt}</span></button>
              {job.nextAt !== null && !bot.paused && job.when.kind !== "once" ? <time className="bot-next" dateTime={new Date(job.nextAt).toISOString()}>{untilWords(job.nextAt, now)}</time> : null}
              <TaskMenu label="Job actions" title="More" actions={[
                { id: "run", label: "Run now", icon: Play, run: async () => { if (await act(() => runJob(job.id))) onRun(); } },
                { id: "edit", label: "Edit", icon: Pencil, run: () => onEdit(job) },
                { id: "remove", label: "Remove", icon: Trash2, danger: true, run: async () => { if (await act(() => removeJob(job.id))) onRemoved(job.id); } },
              ]}><Ellipsis size={15} aria-hidden="true" /></TaskMenu>
            </li>
          ))}
        </ul>
      ) : (
        <div className="bot-chat-empty">
          <CalendarClock size={34} strokeWidth={1.4} aria-hidden="true" />
          <h3>Nothing planned</h3>
          <p>Write below what {bot.name} should do later or again and again, and pick when. What came of it is in the chat.</p>
        </div>
      )}
    </div>
  );
}
