import type { KeyboardEvent, ReactNode } from "react";
import "./SplitWindow.css";

/**
 * A choice whose options need a sentence each: a strip of names, and under it
 * the sentence of the chosen one. Like native radios, Tab reaches the chosen one and the arrow keys move the choice.
 */
export function ChoiceCards<T extends string>({ value, options, onChange, ariaLabel, disabled }: {
  value: T; options: readonly { value: T; label: string; hint: string; art: ReactNode }[]; onChange(value: T): void; ariaLabel: string; disabled?: boolean;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step || disabled) return;
    event.preventDefault();
    const next = (options.findIndex((option) => option.value === value) + step + options.length) % options.length;
    onChange(options[next].value);
    event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]")[next]?.focus();
  };
  return (
    <div className="sw-choices">
      <div className="sw-choice-names" role="radiogroup" aria-label={ariaLabel} onKeyDown={onKeyDown}>
      {options.map((option) => (
        <button key={option.value} type="button" role="radio" aria-checked={option.value === value} tabIndex={option.value === value ? 0 : -1} disabled={disabled} title={option.hint}
          className={`sw-choice ${option.value === value ? "on" : ""}`} onClick={() => onChange(option.value)}>
          {option.art}
          <strong>{option.label}</strong>
        </button>
      ))}
      </div>
      <p aria-live="polite">{options.find((option) => option.value === value)?.hint}</p>
    </div>
  );
}
