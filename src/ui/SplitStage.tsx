import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { AsciiBackdrop, type AsciiScrim } from "./AsciiBackdrop";
import "./SplitWindow.css";

/** The banner on top of a split window's page: the live field running out into the page, and who works here standing at its foot. */
export function SplitStage({ seed, back, className = "", scrim = "fade", children }: { seed: number; back?: { label: string; run: () => void }; className?: string; scrim?: AsciiScrim; children: ReactNode }) {
  return (
    <header className={`sw-stage ${className}`}>
      <AsciiBackdrop theme="graphite" seed={seed} scrim={scrim} />
      {back ? <button type="button" className="icon-btn sw-back" aria-label={back.label} title={back.label} onClick={back.run}><ArrowLeft size={15} aria-hidden="true" /></button> : null}
      {children}
    </header>
  );
}
