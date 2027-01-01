import { lazy, Suspense } from "react";
import { BatteryCharging, Bell, Bot, Check, Clock, FilePen, Gauge, GitBranch, Globe, Keyboard, LayoutGrid, Monitor, Palette, RefreshCw, ShieldCheck, Sparkles, SquareTerminal, WrapText, Wrench, type LucideIcon } from "lucide-react";
import { BotFace } from "../bots/BotFace";
import { MascotPortrait } from "../bots/Mascot";
import type { Figure, IconName, Picture } from "./releases";

// Draws the pictures a release describes (releases.ts) with the app's own
// parts, so they move, stay sharp and never show an older look than the app has.

const ICONS: Record<IconName, LucideIcon> = {
  globe: Globe,
  bell: Bell, bot: Bot, clock: Clock, device: Monitor, editor: FilePen, fix: Wrench, gauge: Gauge, git: GitBranch, keyboard: Keyboard, layout: LayoutGrid,
  palette: Palette, power: BatteryCharging, shield: ShieldCheck, sparkle: Sparkles, terminal: SquareTerminal, text: WrapText, update: RefreshCw,
};
export function ChangeIcon({ name, size }: { name?: IconName; size: number }) {
  const Icon = name ? ICONS[name] : Check;
  return <Icon size={size} strokeWidth={1.9} aria-hidden="true" />;
}

// Help's scenes are a chunk of their own.
const Shot = lazy(() => import("./Shot").then((module) => ({ default: module.Shot })));
const IMAGES = import.meta.glob<string>("./images/*.{png,webp,jpg}", { eager: true, query: "?url", import: "default" });

const Face = ({ figure, size }: { figure: Figure; size: number }) => <BotFace agent={figure.agent ?? "claude"} mascot={figure.mascot} color={figure.color} mood={figure.mood ?? "awake"} size={size} />;

export function PictureView({ picture }: { picture: Picture }) {
  switch (picture.kind) {
    case "scene": return <Suspense fallback={null}><Shot scene={picture.scene} focus={picture.focus} /></Suspense>;
    case "sessions":
      return <ul className="wn-sessions">{picture.rows.map(({ agent, name, note, meter, mark }) => (
        <li key={name}><BotFace agent={agent} mood="awake" size={20} /><strong>{name}</strong><span>{note}</span>
          {meter === undefined ? null : <i><b style={{ width: `${meter}%` }} className={mark !== undefined && meter >= mark ? "is-full" : ""} />{mark === undefined ? null : <u style={{ left: `${mark}%` }} />}</i>}</li>
      ))}</ul>;
    case "crew":
      return picture.figures.some((figure) => figure.name)
        ? <div className="wn-crew">{picture.figures.map((figure) => <div key={figure.name}><Face figure={figure} size={72} /><strong>{figure.name}</strong><span>{figure.note}</span></div>)}</div>
        : <div className="wn-faces">{picture.figures.map((figure, index) => <Face key={index} figure={figure} size={58} />)}</div>;
    case "chat":
      return <div className="wn-pair">
        <Face figure={picture.with} size={92} />
        <div className="wn-talk">{picture.lines.map((line, index) => line.from === "me" ? <p key={index} className="is-mine">{line.text}</p> : (
          <div key={index} className="wn-said">
            {!picture.with.mascot || picture.with.mascot === "agent" ? null : <span className="wn-photo"><MascotPortrait id={picture.with.mascot} color={picture.with.color ?? null} size={24} /></span>}
            <div><p>{line.text}</p>{line.keys ? <div className="wn-keys">{line.keys.map((key) => <span key={key}>{key}</span>)}</div> : null}</div>
          </div>
        ))}</div>
      </div>;
    case "terminal":
      return <div className="wn-pair">
        <div className="wn-term">{picture.lines.map(({ type, text, note }, index) => <p key={index}>{type === "ask" ? <b>❯</b> : type === "call" ? <i>●</i> : null}{text}{note ? <span> {note}</span> : null}</p>)}</div>
        {picture.beside ? <Face figure={picture.beside} size={92} /> : null}
      </div>;
    case "changes":
      return <div className="wn-window">
        <ul>{[0, 1, 2, 3].map((row) => <li key={row} className={row ? "" : "on"}><i /><i /></li>)}</ul>
        <div>{picture.agents.map(({ id, added, removed }, index) => <p key={id}><BotFace agent={id} mood={index === 1 ? "working" : "awake"} size={30} /><b style={{ width: `${added}%` }} /><u style={{ width: `${removed}%` }} /></p>)}</div>
      </div>;
    case "icon": return <ChangeIcon name={picture.icon} size={76} />;
    case "keys": return <div className="wn-keycaps">{picture.keys.map((key) => <kbd key={key}>{key}</kbd>)}</div>;
    case "image": return <img className="wn-image" src={IMAGES[`./images/${picture.file}`]} alt={picture.alt} />;
  }
}
