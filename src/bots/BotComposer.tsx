import { useRef, type ReactNode, type RefObject } from "react";
import { IS_MAC } from "../shortcuts";
import { useAutoGrow } from "../ui/useAutoGrow";
import { BotWhen, type BotPlan } from "./BotWhen";

export const PROMPT_MAX = 6000;

/** What to do and when: the order on top, one line that grows as it is written, its time and the button at the foot. */
export function BotComposer({ prompt, plan, now, onPrompt, onPlan, onSubmit, placeholder, scheduleOnly, inputRef, children }: {
  prompt: string; plan: BotPlan; now: number;
  onPrompt: (prompt: string) => void; onPlan: (plan: BotPlan) => void; onSubmit: () => void;
  placeholder: string; scheduleOnly?: boolean; inputRef?: RefObject<HTMLTextAreaElement>; children?: ReactNode;
}) {
  const own = useRef<HTMLTextAreaElement>(null);
  const input = inputRef ?? own;
  useAutoGrow(input, prompt, { minLines: 1, maxLines: 12 });
  return (
    <div className="ns-composer bot-composer">
      <textarea ref={input} rows={1} className="bot-prompt" value={prompt} maxLength={PROMPT_MAX} aria-label="What should it do?" placeholder={placeholder}
        onChange={(event) => onPrompt(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter" && (IS_MAC ? event.metaKey : event.ctrlKey)) { event.preventDefault(); onSubmit(); } }} />
      <div className="bot-composer-foot">
        <BotWhen plan={plan} onChange={onPlan} now={now} scheduleOnly={scheduleOnly} />
        {children ? <div className="bot-composer-actions">{children}</div> : null}
      </div>
    </div>
  );
}
