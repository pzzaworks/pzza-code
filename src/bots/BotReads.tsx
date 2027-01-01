import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { FileText, Folder, X } from "lucide-react";
import { PathField } from "../ui/PathField";
import { registerTerminalDropTarget, releaseNativeDrop } from "../terminal/fileDrop";
import { usePathDrag } from "../terminal/folderDrop";
import { fetchBotFiles, type BotFile } from "./botApi";
import "../ui/PromptFiles.css";

// The files and folders of this device that go with a bot's system prompt. It
// is told where they are and reads them itself, so an edit needs no new bot.

const MOST = 10;
const baseName = (path: string) => path.split("/").pop() || path;

/** The box a system prompt is written in, with its files below the words. */
export function BotReads({ reads, onChange, children }: { reads: string[]; onChange: (reads: string[]) => void; children: ReactNode }) {
  const [known, setKnown] = useState<ReadonlyMap<string, BotFile>>(new Map());
  const [problem, setProblem] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const held = useRef(reads);
  held.current = reads;
  const alive = useRef<AbortController | null>(null);
  const over = usePathDrag((state) => state.attachTo !== null && state.attachTo === box.current);

  /** The list as it is kept: under "~", and nothing twice. What cannot go with a bot is said here, not at saving. */
  const add = useCallback(async (paths: string[]) => {
    const signal = alive.current?.signal;
    if (!paths.length || !signal) return;
    try {
      const found = (await fetchBotFiles({ files: [...held.current, ...paths], text: "" }, signal)).files;
      if (signal.aborted) return;
      if (found.length > MOST) throw new Error(`A system prompt can have at most ${MOST} files and folders. Add the folder they are in instead.`);
      setProblem("");
      onChange(found.map((file) => file.path));
    } catch (error) {
      if (!signal.aborted) setProblem(error instanceof Error ? error.message : "This could not be added.");
    }
  }, [onChange]);

  useEffect(() => {
    const control = new AbortController();
    alive.current = control;
    const element = box.current;
    const stop = element ? registerTerminalDropTarget(element, {
      attaches: true,
      refuse: setProblem,
      accept: (drop) => {
        // Only the app is told where a dropped file is; a browser hands over its content alone.
        if ("files" in drop) { setProblem("Choose it with Add a file: a browser does not say where a dropped file is."); return; }
        void releaseNativeDrop(drop.native).catch(() => {});
        void add(drop.native.paths);
      },
    }) : undefined;
    return () => { control.abort(); stop?.(); };
  }, [add]);

  const chosen = reads.join("\n");
  useEffect(() => {
    if (!chosen) return;
    const control = new AbortController();
    fetchBotFiles({ files: chosen.split("\n"), text: "" }, control.signal)
      .then((found) => setKnown(new Map(found.files.map((file) => [file.path, file]))), () => { /* saving says what is wrong with the list */ });
    return () => control.abort();
  }, [chosen]);

  return (
    <>
      <div ref={box} className={`bot-system-box ${over ? "takes-files" : ""}`}>
        {children}
        {reads.length ? (
          <ul className="prompt-files" aria-label="Files with the system prompt">
            {reads.map((path) => {
              const gone = known.get(path)?.gone;
              const Icon = known.get(path)?.folder ? Folder : FileText;
              return <li key={path} title={gone ? `${path} is not there any more` : path} className={gone ? "is-gone" : undefined}>
                <Icon size={14} aria-hidden="true" />
                <span>{baseName(path)}{gone ? " (not found)" : ""}</span>
                <button type="button" aria-label={`Remove ${path}`} title="Remove" onClick={() => onChange(reads.filter((other) => other !== path))}><X size={11} aria-hidden="true" /></button>
              </li>;
            })}
          </ul>
        ) : null}
        <div className="bot-system-foot">
          <PathField value="" mode="file" host="" fixedHost placeholder="Add a file" pickerTitle="Choose a file it reads" onChange={(path) => void add([path])} />
          <PathField value="" mode="folder" host="" fixedHost placeholder="Add a folder" pickerTitle="Choose a folder it can look into" onChange={(path) => void add([path])} />
        </div>
      </div>
      {problem ? <p className="bot-note is-warning" role="alert">{problem}</p> : null}
    </>
  );
}
