import type { KeyboardEvent } from "react";
import "./Segmented.css";

// A compact choice between a few options, shown side by side as a radio group.
// Like native radios, Tab reaches the chosen option and the arrow keys (Home,
// End) move the choice.
export function Segmented<T extends string | number>({ value, options, onChange, ariaLabel, size = "md", className = "" }: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange(value: T): void;
  ariaLabel: string;
  size?: "sm" | "md";
  className?: string;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = options.findIndex((option) => option.value === value);
    const last = options.length - 1;
    const next = event.key === "ArrowRight" || event.key === "ArrowDown" ? (index >= last ? 0 : index + 1)
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (index <= 0 ? last : index - 1)
      : event.key === "Home" ? 0 : event.key === "End" ? last : null;
    if (next === null || !options[next]) return;
    event.preventDefault();
    onChange(options[next].value);
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]");
    buttons[next]?.focus();
  };
  return <div className={`segmented${size === "sm" ? " segmented-sm" : ""}${className ? ` ${className}` : ""}`} role="radiogroup" aria-label={ariaLabel} onKeyDown={onKeyDown}>
    {options.map((option, index) => <button key={option.value} type="button" role="radio" aria-checked={option.value === value}
      tabIndex={option.value === value || (index === 0 && !options.some((item) => item.value === value)) ? 0 : -1}
      className={`segmented-option${option.value === value ? " segmented-on" : ""}`} onClick={() => onChange(option.value)}>
      {option.label}
    </button>)}
  </div>;
}
