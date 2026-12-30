import type { ReactNode } from "react";

/** The end of a list that shows only its first lines. */
export function MoreLines({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return <button type="button" className="bot-more" onClick={onClick}>{children}</button>;
}
