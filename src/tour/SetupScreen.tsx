import { useEffect, useRef, useState, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, Loader2 } from "lucide-react";
import { PERMISSIONS_SUPPORTED } from "../state/permissions";
import { refreshDefaultEditor, useDefaultEditor } from "../state/defaultEditor";
import { useStore } from "../state/store";
import { SetupDefaultEditor, SetupHealth, SetupPermissions, SetupRequirements, useRequirementsReady } from "./SetupSteps";
import "./OnboardingTour.css";
import "./SetupScreen.css";
import { markSetupDone } from "./progress";
import { AsciiBackdrop } from "../ui/AsciiBackdrop";

// First launch opens setup before the UI tour: what PzzaCode needs on this
// machine, one step at a time. Node.js and tmux install first; the privacy
// permissions come after, because macOS can only grant tmux its permissions
// once tmux exists.

interface SetupStep {
  id: string;
  title: string;
  body: string;
  content: ComponentType;
}

function Requirements() {
  return <>
    <SetupHealth />
    <SetupRequirements />
  </>;
}

const STEPS: SetupStep[] = [
  {
    id: "requirements",
    title: "Welcome to PzzaCode",
    body: PERMISSIONS_SUPPORTED
      ? "Every terminal and coding agent on one grid. It runs on Node.js and tmux, which keeps your terminals alive; what is missing installs itself with Homebrew."
      : "Every terminal and coding agent on one grid. It needs tmux on this machine, which keeps your terminals alive.",
    content: Requirements,
  },
  ...(PERMISSIONS_SUPPORTED ? [{
    id: "permissions",
    title: "Privacy permissions",
    body: "Allow what your tools and tmux need. Each Allow shows the macOS prompt or opens the right page in System Settings.",
    content: SetupPermissions,
  }] : []),
];

// Optional, and only where the macOS app reports it can change default apps.
const DEFAULT_EDITOR_STEP: SetupStep = {
  id: "default-editor",
  title: "Open code files with PzzaCode",
  body: "Code and text files you open from Finder open right in the editor. Open a terminal next to one whenever you need it.",
  content: SetupDefaultEditor,
};

function useSetupSteps(): SetupStep[] {
  const editorSupported = useDefaultEditor(state => state.status?.supported === true);
  return editorSupported ? [...STEPS, DEFAULT_EDITOR_STEP] : STEPS;
}

// Setup stands over the live field as a session window of its own: where you
// are in its header, the step, and Back / Continue at its foot.
// It cannot be skipped: the requirements step moves on (to the permissions, or
// Finish setup where there are none) only once they are installed.
export function SetupScreen({ open, onDone }: { open: boolean; onDone: () => void }) {
  const [index, setIndex] = useState(0);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const ready = useRequirementsReady();
  const steps = useSetupSteps();

  useEffect(() => {
    if (open) setIndex(0);
  }, [open]);
  // Decides whether the default editor step is part of setup.
  useEffect(() => {
    if (open) void refreshDefaultEditor();
  }, [open]);
  useEffect(() => {
    useStore.getState().setSetupVisible(open);
    return () => useStore.getState().setSetupVisible(false);
  }, [open]);
  useEffect(() => {
    if (open) primaryRef.current?.focus({ preventScroll: true });
  }, [open, index]);

  if (!open) return null;
  const page = steps[Math.min(index, steps.length - 1)];
  const last = index === steps.length - 1;
  const waiting = page.id === "requirements" && !ready;
  const go = (step: 1 | -1) => {
    if (waiting && step === 1) return;
    if (last && step === 1) {
      markSetupDone();
      onDone();
      return;
    }
    setIndex(Math.min(steps.length - 1, Math.max(0, index + step)));
  };
  const Content = page.content;

  return createPortal(
    <div className="setup-screen pzza-portal" role="dialog" aria-modal="true" aria-label="Set up PzzaCode">
      <AsciiBackdrop theme="cobalt" seed={12} scrim="center" />
      {/* Keeps the window draggable by its top edge; nothing is drawn here. */}
      <div className="setup-drag" data-tauri-drag-region />
      <main className="setup-main">
        <section className="setup-window">
          <header className="setup-window-head">
            <img src="/pzzacode.svg" alt="" className="setup-logo" />
            <span>Set up PzzaCode</span>
            {steps.length > 1 ? <span className="setup-count">Step {index + 1} of {steps.length}</span> : null}
          </header>
          <div className="setup-window-body" key={page.id}>
            <h1 className="setup-step-title">{page.title}</h1>
            <p className="setup-step-body">{page.body}</p>
            <div className="setup-step-content"><Content /></div>
          </div>
          <footer className="setup-actions">
            {waiting ? <span className="setup-wait" role="status"><Loader2 size={13} className="sw-spin" aria-hidden="true" />Waiting for the requirements to finish installing</span> : null}
            <span className="setup-spacer" />
            {index > 0 ? <button type="button" className="btn" onClick={() => go(-1)}>Back</button> : null}
            <button type="button" ref={primaryRef} className="btn btn-accent" disabled={waiting} onClick={() => go(1)}>
              {last ? "Finish setup" : "Continue"}{last ? null : <ArrowRight size={14} aria-hidden="true" />}
            </button>
          </footer>
        </section>
      </main>
    </div>,
    document.body,
  );
}
