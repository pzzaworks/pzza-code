import { useEffect, useRef, useState, type ClipboardEvent, type ReactNode, type RefObject } from "react";
import { FileText, Paperclip, X } from "lucide-react";
import { discardTerminalDrop, uploadTerminalDrop } from "../serverApi";
import { HAS_TAURI } from "../tauriEnv";
import { readNativeDrop, registerTerminalDropTarget, releaseNativeDrop, validateDroppedFiles, type TerminalDrop } from "../terminal/fileDrop";
import { usePathDrag } from "../terminal/folderDrop";
import { copiedAsText } from "./ContextMenu";
import { addFiles, attachedPrompt, type FoundFile, type PromptFile } from "./promptFileList";
import "./PromptFiles.css";

// Files and screenshots that go with a prompt: pasted into it, dropped on its
// box or picked. They wait here and are copied to the chosen device only when
// the prompt is sent, which then names them by their path on that device.

// What is attached and not sent stays while the app is open, as the words next to it do.
const unsent = new Map<string, PromptFile[]>();

const baseName = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;

interface Options {
  /** Which prompt these belong to. */
  id: string;
  /** The box files can be dropped on. */
  box: RefObject<HTMLElement | null>;
  enabled: boolean;
  onProblem: (problem: string | null) => void;
}

export interface PromptFiles {
  any: boolean;
  /** True while the files are on their way to the device. */
  sending: boolean;
  /** True while files are held over the box. */
  over: boolean;
  onPaste: (event: ClipboardEvent) => void;
  list: ReactNode;
  button: ReactNode;
  /** Copies the files to a device ("" is this one) and returns each prompt with their paths, none longer than `max`. */
  send: (prompts: readonly string[], host: string, max: number) => Promise<string[]>;
  clear: () => void;
}

export function usePromptFiles({ id, box, enabled, onProblem }: Options): PromptFiles {
  const [files, setFiles] = useState<PromptFile[]>(() => unsent.get(id) ?? []);
  const [sending, setSending] = useState(false);
  const held = useRef(files);
  const report = useRef(onProblem);
  report.current = onProblem;
  const picker = useRef<HTMLInputElement>(null);
  const over = usePathDrag((state) => state.attachTo !== null && state.attachTo === box.current);
  const can = enabled && !sending;

  const change = (next: PromptFile[]) => {
    for (const item of held.current) if (item.preview && !next.some((other) => other.preview === item.preview)) URL.revokeObjectURL(item.preview);
    held.current = next;
    unsent.set(id, next);
    setFiles(next);
  };
  const add = (found: readonly FoundFile[]) => {
    if (!found.length) return;
    try {
      const next = addFiles(held.current, found);
      // One with a path is only copied for another device, which checks it then.
      const copies = next.flatMap((item) => (item.file && !item.path ? [item.file] : []));
      if (copies.length) validateDroppedFiles(copies);
      change(next.map((item) => (item.file?.type.startsWith("image/") && !item.preview ? { ...item, preview: URL.createObjectURL(item.file) } : item)));
      report.current(null);
    } catch (error) {
      report.current(error instanceof Error ? error.message : "These files cannot be attached.");
    }
  };

  useEffect(() => {
    const element = box.current;
    if (!element || !can) return;
    const accept = async (drop: TerminalDrop) => {
      if ("files" in drop) return add(drop.files.map((file) => ({ name: file.name, file })));
      const { native } = drop;
      try {
        // What cannot be read, as a folder, stays a path: that is all this device needs.
        const read = native.error ? [] : await readNativeDrop(native, AbortSignal.timeout(30_000)).catch((): File[] => []);
        add(native.paths.map((path) => ({ name: baseName(path), path, file: read[native.files.findIndex((file) => file.path === path)] })));
      } finally {
        void releaseNativeDrop(native).catch(() => {});
      }
    };
    return registerTerminalDropTarget(element, { attaches: true, accept: (drop) => void accept(drop), refuse: (reason) => report.current(reason) });
  }, [can]);

  const send = async (prompts: readonly string[], host: string, max: number): Promise<string[]> => {
    const sent = held.current;
    if (!sent.length) return [...prompts];
    const pathHere = (item: PromptFile) => (HAS_TAURI && !host ? item.path : undefined);
    const copies = sent.filter((item) => !pathHere(item));
    const stuck = copies.find((item) => !item.file);
    if (stuck) throw new Error(`"${stuck.name}" cannot be copied to another device: only files up to 16 MB can. Remove it or choose this device.`);
    setSending(true);
    try {
      const copied = copies.length ? await uploadTerminalDrop(copies.flatMap((item) => (item.file ? [item.file] : [])), HAS_TAURI ? host : host || undefined, new AbortController().signal) : null;
      const paths = sent.map((item) => pathHere(item) ?? copied?.paths[copies.indexOf(item)] ?? "");
      const full = prompts.map((prompt) => attachedPrompt(prompt, paths));
      if (full.some((prompt) => prompt.length > max)) {
        if (copied) void discardTerminalDrop(copied.id).catch(() => {});
        throw new Error(`With its files the prompt is longer than ${max} characters. Shorten it or remove a file.`);
      }
      return full;
    } finally {
      setSending(false);
    }
  };

  return {
    any: files.length > 0, sending, over, send,
    clear: () => change([]),
    onPaste: (event) => {
      const clipboard = event.clipboardData;
      const pasted = Array.from(clipboard.files);
      // A copied table or paragraph brings a picture of itself along: that is text.
      if (!can || !pasted.length || copiedAsText(clipboard.getData("text"), clipboard.getData("text/html"))) return;
      event.preventDefault();
      add(pasted.map((file) => ({ name: file.name || "image", file })));
    },
    list: files.length ? (
      <ul className="prompt-files" aria-label="Attached files">
        {files.map((item) => (
          <li key={item.key} title={item.path ?? item.name}>
            {item.preview ? <img src={item.preview} alt="" /> : <FileText size={14} aria-hidden="true" />}
            <span>{item.name}</span>
            <button type="button" aria-label={`Remove ${item.name}`} title="Remove" disabled={!can} onClick={() => change(held.current.filter((other) => other !== item))}><X size={11} aria-hidden="true" /></button>
          </li>
        ))}
      </ul>
    ) : null,
    button: (
      <>
        <button type="button" className="icon-btn prompt-attach" aria-label="Attach files" title="Attach files. You can also paste or drop them here." disabled={!can} onClick={() => picker.current?.click()}><Paperclip size={14} aria-hidden="true" /></button>
        <input ref={picker} type="file" multiple hidden onChange={(event) => {
          const picked = Array.from(event.target.files ?? []);
          event.target.value = "";
          add(picked.map((file) => ({ name: file.name, file })));
        }} />
      </>
    ),
  };
}
