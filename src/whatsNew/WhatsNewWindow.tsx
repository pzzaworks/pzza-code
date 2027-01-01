import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import { useBotsUi } from "../bots/botStore";
import { VOICES } from "../sound/soundRules";
import { previewVoice } from "../sound/sounds";
import { useTasksUi } from "../tasks/taskStore";
import { Modal } from "../ui/Modal";
import { Select } from "../ui/Select";
import { SplitStage } from "../ui/SplitStage";
import { ChangeIcon, PictureView } from "./pictures";
import { headlineOf, lineFor, pagesOf, wordsOf, type Release } from "./releaseLog";
import { useWhatsNew } from "./whatsNew";
import "./WhatsNew.css";

/** What a story leads to; one that `stays` is tried right here. */
const TARGETS = {
  bots: { label: "Open Bots", stays: false, open: () => useBotsUi.getState().show() },
  tasks: { label: "Open Tasks", stays: false, open: () => useTasksUi.getState().show() },
  voice: { label: "Hear the voice", stays: true, open: () => void previewVoice(VOICES[0]).catch(() => { /* No audio device. */ }) },
};
const dateOf = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/**
 * What the versions brought, a page at a time: the pictures of each, then its
 * smaller things. `browse` puts the list of versions beside them, with a search
 * through everything they say.
 */
export function WhatsNewWindow({ releases, browse }: { releases: readonly Release[]; browse: boolean }) {
  const close = useWhatsNew((state) => state.close);
  const [pages] = useState(() => pagesOf(releases));
  const words = useMemo(() => pages.map(wordsOf), [pages]);
  const [at, setAt] = useState(0);
  const [query, setQuery] = useState("");
  const next = useRef<HTMLButtonElement>(null);
  const current = useRef<HTMLButtonElement>(null);
  const page = pages[at];
  const last = at === pages.length - 1;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest("[role=listbox], .cselect, input")) return;
      const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (step && !event.metaKey && !event.ctrlKey && !event.altKey) setAt((now) => Math.max(0, Math.min(pages.length - 1, now + step)));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pages.length]);
  useEffect(() => { current.current?.scrollIntoView({ block: "nearest" }); }, [page?.version]);

  if (!page) return null;
  const shown = releases.filter(({ version }) => pages.some((item) => item.version === version));
  const first = pages.findIndex(({ version }) => version === page.version);
  const own = pages.filter(({ version }) => version === page.version);
  const target = page.kind === "story" && page.story.open ? TARGETS[page.story.open] : null;
  const wanted = query.trim().toLowerCase();
  // The first page of each version that says what is searched for.
  const found = shown.flatMap((release) => {
    const index = pages.findIndex(({ version }, position) => version === release.version && (!wanted || words[position]?.includes(wanted)));
    return index < 0 ? [] : [{ release, index }];
  });
  return (
    <Modal open onClose={close} title={`What's new in ${page.version}`} className={browse ? "wn wn-history" : "wn"} initialFocusRef={next}>
      {browse ? <aside className="wn-list">
        <label className="wn-filter">
          <Search size={13} aria-hidden="true" />
          <input type="search" value={query} placeholder="Search every version" aria-label="Search every version" spellCheck={false} autoComplete="off" onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); } }} />
        </label>
        <nav aria-label="Versions">
          {found.map(({ release, index }) => {
            const active = release.version === page.version;
            const line = wanted && pages[index] ? lineFor(pages[index], wanted) : headlineOf(release);
            return <button key={release.version} type="button" title={line} ref={active ? current : undefined} aria-current={active ? "true" : undefined} onClick={() => setAt(index)}>
              <strong>{release.version}</strong>{release.date ? <time dateTime={release.date}>{dateOf(release.date)}</time> : null}
              <span>{line}</span>
            </button>;
          })}
          {found.length ? null : <p>No version mentions “{query.trim()}”.</p>}
        </nav>
      </aside> : null}
      <div className="wn-main">
        <div className="wn-page" key={at} aria-live="polite">
          {page.kind === "story" ? <>
            {/* A scene has its theme's own colors, so it lies on the stage and not in it. */}
            {page.story.picture.kind === "scene" ? <div className="wn-frame" aria-hidden="true"><SplitStage seed={17 + at * 12} scrim="bottom" className="wn-picture"><span /></SplitStage><PictureView picture={page.story.picture} /></div>
              : <SplitStage seed={17 + at * 12} scrim="bottom" className="wn-picture"><div className="wn-scene" aria-hidden="true"><PictureView picture={page.story.picture} /></div></SplitStage>}
            <div className="wn-words"><h2>{page.title}</h2><p>{page.story.text}</p></div>
          </> : <>
            <SplitStage seed={17 + at * 12} scrim="bottom" className="wn-picture is-low"><div className="wn-scene wn-version" aria-hidden="true"><img src="/pzzacode.svg" alt="" />{page.version}</div></SplitStage>
            <div className="wn-words wn-changes">
              <h2>{page.title}</h2>
              <ul>{page.changes.map(({ icon, text }) => <li key={text}><ChangeIcon name={icon} size={15} />{text}</li>)}</ul>
            </div>
          </>}
        </div>
        <footer className="wn-foot">
          {shown.length > 1 ? <Select value={page.version} ariaLabel="Version" searchable={browse} className="ns-pill" options={shown.map(({ version }) => ({ value: version, label: version }))} onChange={(version) => setAt(pages.findIndex((item) => item.version === version))} /> : null}
          {own.length > 1 ? <nav className="wn-dots" aria-label={`Pages of ${page.version}`}>{own.map((item, index) => (
            <button key={item.title} type="button" title={item.title} aria-label={item.title} aria-current={first + index === at ? "step" : undefined} onClick={() => setAt(first + index)} />
          ))}</nav> : null}
          <span className="wn-gap" />
          {target ? <button type="button" className="btn btn-sm" onClick={() => { if (!target.stays) close(); target.open(); }}>{target.label}</button> : null}
          {at > 0 ? <button type="button" className="btn btn-sm" onClick={() => setAt(at - 1)}>Back</button> : null}
          <button type="button" ref={next} className="btn btn-sm btn-accent" onClick={() => (last ? close() : setAt(at + 1))}>{last ? "Done" : "Next"}</button>
        </footer>
      </div>
    </Modal>
  );
}
