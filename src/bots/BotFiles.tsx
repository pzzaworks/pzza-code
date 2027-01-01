import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { PathField } from "../ui/PathField";
import { fetchBotFiles, type BotFile } from "./botApi";

// The files of this device a bot takes along to another one. What its system
// prompt and jobs name is offered, never taken by itself: a prompt also names
// folders the bot has to stay out of.

const SETTLE_MS = 500;

function sizeWords(kb: number | null): string {
  if (kb === null) return "";
  if (kb < 1000) return `${Math.max(1, kb)} KB`;
  const mb = kb / 1024;
  return mb < 1000 ? `${Math.max(1, Math.round(mb))} MB` : `${(mb / 1024).toFixed(1)} GB`;
}

export function BotFiles({ id, files, declined, reads, text, device, stay, onChange, onDecline }: { id?: string; files: string[]; /** Named ones not to offer again. */ declined: string[]; /** Those of its system prompt, which go along anyway. */ reads: string[]; text: string; device: string; /** It lives there, so its files do too. */ stay: boolean; onChange: (files: string[]) => void; onDecline: (path: string) => void }) {
  const [sizes, setSizes] = useState<ReadonlyMap<string, number | null>>(new Map());
  const [named, setNamed] = useState<BotFile[]>([]);
  const chosen = files.join("\n");
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchBotFiles({ id, files: chosen ? chosen.split("\n") : [], text }, controller.signal).then((found) => {
        setNamed(found.named);
        setSizes(new Map([...found.files, ...found.named].map((file) => [file.path, file.kb])));
        // As it is kept: under "~", and without one that another already holds.
        const kept = found.files.map((file) => file.path);
        if (kept.join("\n") !== chosen) onChange(kept);
      }, () => { /* sizes and offers are extras; saving says what is wrong with the list */ });
    }, SETTLE_MS);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id, chosen, text, onChange]);

  const offered = named.filter((file) => !files.includes(file.path) && ![...reads, ...declined].some((path) => file.path === path || file.path.startsWith(`${path}/`)));
  return (
    <div className="bot-field">
      <h3 className="bot-heading">Takes along</h3>
      {files.length ? (
        <ul className="bot-lines bot-files">
          {files.map((file) => (
            <li key={file}><p className="bot-line"><strong title={file}>{file}</strong></p><span className="bot-file-size">{sizeWords(sizes.get(file) ?? null)}</span>
              <button type="button" className="btn btn-sm" aria-label={`Leave ${file} here`} onClick={() => onChange(files.filter((item) => item !== file))}>Remove</button></li>
          ))}
        </ul>
      ) : null}
      <div className="bot-picks">
        <PathField value="" mode="folder" host="" fixedHost placeholder="Add a folder" pickerTitle="Choose a folder it takes along" className="ns-pill" onChange={(path) => onChange([...files, path])} />
      </div>
      <p className="bot-note">
        {reads.length ? "The files of its system prompt go along too. " : null}
        {stay ? `They are copied to ${device} once, and the bot works on them there. What it changed comes back when it is run by this device again.`
          : `The files stay on this device. ${device} gets the newest before every job, and what the bot changed comes back after it.`}
      </p>
      {offered.length ? (
        <>
          <p className="bot-note bot-files-offered">Not taken along, but its texts name {offered.length === 1 ? "this" : "these"}:</p>
          <ul className="bot-lines bot-files">
            {offered.map((file) => (
              <li key={file.path}><p className="bot-line"><span title={file.path}>{file.path}</span></p><span className="bot-file-size">{sizeWords(file.kb)}</span>
                <button type="button" className="btn btn-sm" aria-label={`Take ${file.path} along`} onClick={() => onChange([...files, file.path])}>Add</button>
                <button type="button" className="icon-btn" title="Do not offer it again" aria-label={`Do not offer ${file.path} again`} onClick={() => onDecline(file.path)}><X size={14} aria-hidden="true" /></button></li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
