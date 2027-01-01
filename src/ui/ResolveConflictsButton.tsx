import { useState } from "react";
import { GitMerge } from "lucide-react";
import { sendConflictToAgent, type LandResult, type MergeConflict } from "../worktreeLand";
import { AsyncButton } from "./AsyncButton";

/** Hands a merge that stopped on conflicts to the agent working in that worktree. */
export function ResolveConflictsButton({ conflict, onResult }: { conflict: MergeConflict; onResult(result: LandResult): void }) {
  const [sending, setSending] = useState(false);
  const send = async () => {
    setSending(true);
    const result = await sendConflictToAgent(conflict);
    setSending(false);
    onResult(result);
  };
  return <AsyncButton className="btn btn-sm" icon={GitMerge} iconSize={13} loading={sending} disabled={sending} onClick={() => void send()}
    title={`Asks it to merge ${conflict.base} into ${conflict.branch}, resolve the conflicts and commit`}>Ask the agent to resolve</AsyncButton>;
}
