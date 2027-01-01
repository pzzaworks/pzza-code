import { ListTodo } from "lucide-react";
import { countLabel } from "../panels/Notifications";
import { TASKS_SHORTCUT } from "../shortcuts";
import { TASK_SURFACES } from "../lazySurfaces";
import { whenLoaded } from "../lazySurface";
import { WindowButton } from "../ui/WindowButton";
import { useTasksUi } from "./taskStore";
import { useNeedsYouCount } from "./taskView";

/** The way into the Tasks window; it counts the tasks that need you. */
export function TasksButton({ onOpen }: { onOpen: () => void }) {
  const needsYou = useNeedsYouCount();
  const open = useTasksUi((state) => state.open);
  const label = needsYou ? `Tasks: ${needsYou} ${needsYou === 1 ? "needs" : "need"} you` : "Tasks";
  return <WindowButton icon={ListTodo} name="Tasks" label={label} shortcut={TASKS_SHORTCUT} badge={needsYou ? countLabel(needsYou) : null} open={open} tourId="tasks"
    onWarm={() => void TASK_SURFACES[0].preload()}
    onClick={() => { onOpen(); if (open) useTasksUi.getState().close(); else whenLoaded(TASK_SURFACES, () => useTasksUi.getState().show()); }} />;
}
