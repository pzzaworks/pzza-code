import type { CSSProperties, ReactNode } from "react";
import { BOT_MASCOTS, type PizzaMascot } from "../../server/lib/bot-mascots.js";
import { IconLayers } from "../ui/IconLayers";
import { MASCOT_SHAPES } from "./mascotShapes";
import "./Mascot.css";

// The pizza crew: each one is a single shape in a single color on a 48-unit
// sheet (mascotShapes.ts), with two eyes left open in it: white, or the color
// its bot was given. The silhouette says
// what it is, the eyes who it is and what it is up to (Mascot.css). The eyes
// are a layer of their own in the color behind the shape, so they can move
// (see IconLayers).

interface Look {
  name: string;
  /** Middle of the pair, how far each is from it, and one eye's width and height. */
  eyes: readonly [x: number, y: number, apart: number, width: number, height: number];
  /** How far the eyes lean toward each other, in degrees; below 0 they lean apart. */
  lean?: number;
  /** How the whole shape moves while it works (Mascot.css). */
  move: "hop" | "roll" | "squash" | "sway" | "swing" | "swim" | "twist" | "puff" | "flicker";
}

const LOOKS: Record<PizzaMascot, Look> = {
  slice: { name: "Slice", eyes: [24, 18, 6, 4.8, 8.8], move: "hop" },
  tomato: { name: "Tomato", eyes: [24, 27, 6.6, 4.8, 8.8], lean: 12, move: "roll" },
  mushroom: { name: "Mushroom", eyes: [24, 14, 6.6, 4.8, 7.6], move: "squash" },
  basil: { name: "Basil", eyes: [25, 21, 6, 4.8, 8.8], move: "sway" },
  pepper: { name: "Chili", eyes: [34, 20, 4.8, 4.2, 7.6], move: "swing" },
  cheese: { name: "Cheese", eyes: [31.5, 26, 5.8, 4.8, 8.4], move: "hop" },
  onion: { name: "Onion", eyes: [24, 26, 6.2, 4.8, 8.8], lean: 16, move: "roll" },
  anchovy: { name: "Anchovy", eyes: [29, 23, 5.8, 4.8, 8.8], move: "swim" },
  pineapple: { name: "Pineapple", eyes: [24, 31, 6, 4.8, 8.8], move: "twist" },
  chef: { name: "Chef's hat", eyes: [24, 20.5, 6.4, 4.8, 8.8], move: "puff" },
  flame: { name: "Oven fire", eyes: [24, 31, 6, 4.8, 8.8], move: "flicker" },
};

export const mascotName = (mascot: PizzaMascot) => LOOKS[mascot].name;

/** A member of the crew. The state around it (.is-working, .is-idle, .is-asking) says what it is up to. */
export function Mascot({ id, color, size }: { id: PizzaMascot; color?: string | null; size: number }) {
  const { eyes: [x, y, , , height], move } = LOOKS[id];
  // Closed, every eye is a line of the same weight.
  const eyes: CSSProperties & Record<"--shut", number> = { transformOrigin: `${(x / 48) * 100}% ${(y / 48) * 100}%`, "--shut": 2 / height };
  // Each starts at a moment of its own, so a row of them never moves as one.
  const beat: CSSProperties & Record<"--beat", string> = { "--beat": `${BOT_MASCOTS.indexOf(id) * -0.73}s` };
  return (
    <IconLayers className="mascot" width={size}>
      <span className={`mascot-body mascot-${move}`} style={beat}>
        <Layer><Shape id={id} color={color ?? "var(--mascot-plain)"} /></Layer>
        <span className="mascot-look">
          <Layer className="mascot-eyes" style={eyes}><Eyes id={id} /></Layer>
        </span>
      </span>
    </IconLayers>
  );
}

/** What a profile photo stands on. */
export const GROUND = "#121317";
/** The same character in one picture, its profile photo elsewhere: caught in the middle of a happy jump. */
export function MascotPortrait({ id, color, size }: { id: PizzaMascot; color: string | null; size: number }) {
  const tilt = BOT_MASCOTS.indexOf(id) % 2 ? 11 : -11;
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="-12 -12 72 72" color={GROUND}>
      <path d="M-12-12h72v72h-72z" fill="currentColor" /><g transform={`translate(24 24) rotate(${tilt}) scale(1.02 1.08) translate(-24 -24)`}><Shape id={id} color={color ?? "#ffffff"} /><HappyEyes id={id} /></g>
    </svg>
  );
}

/** Both eyes squeezed into an arch, as a smile does. */
function HappyEyes({ id }: { id: PizzaMascot }) {
  const { eyes: [x, y, apart] } = LOOKS[id];
  const half = apart * 0.56;
  return <>{[-1, 1].map((side) => <path key={side} d={`M${x + side * apart - half} ${y + 2}a${half} ${half * 1.15} 0 0 1 ${half * 2} 0`} fill="none" stroke="currentColor" strokeWidth="2.7" strokeLinecap="round" />)}</>;
}

function Layer({ className, style, children }: { className?: string; style?: CSSProperties; children: ReactNode }) {
  return <svg className={className} style={style} viewBox="0 0 48 48">{children}</svg>;
}

function Shape({ id, color }: { id: PizzaMascot; color: string }) {
  const { path, place, line } = MASCOT_SHAPES[id];
  return <g transform={place} style={{ fill: color }}><path d={path} />{line ? <path d={line.path} style={{ fill: "none", stroke: color }} strokeWidth={line.width} strokeLinecap="round" strokeLinejoin="round" /> : null}</g>;
}

function Eyes({ id }: { id: PizzaMascot }) {
  const { eyes: [x, y, apart, width, height], lean = 0 } = LOOKS[id];
  return <>{[-1, 1].map((side) => {
    const at = x + side * apart;
    return <rect key={side} x={at - width / 2} y={y - height / 2} width={width} height={height} rx={Math.min(width, height) / 2} fill="currentColor" transform={lean ? `rotate(${side * lean} ${at} ${y})` : undefined} />;
  })}</>;
}
