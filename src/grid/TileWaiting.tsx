import { shortAge, WAITING_LABELS, type WaitingSession } from "./waiting";
import { useNow } from "../ui/useNow";
import "./TileWaiting.css";

/** What a tile you are not looking at has for you, in its header: a word for it, and since when. */
export function TileWaiting({ waiting }: { waiting: WaitingSession }) {
  const now = useNow(true, 30000);
  return (
    <span className={`tile-waiting is-${waiting.kind}`} title={waiting.text || undefined}>
      <span>{WAITING_LABELS[waiting.kind]}</span>
      <time dateTime={new Date(waiting.since).toISOString()}>{shortAge(waiting.since, now)}</time>
    </span>
  );
}
