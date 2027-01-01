import { useEffect, useState } from "react";
import AsciiField, { holdIntros, type AsciiThemeName } from "../help/generated/kit/components/home/AsciiField";
import "./AsciiBackdrop.css";

// The website's live ASCII field (synced from pzza-code-web with the Help
// scenes) as a background for the app's own surfaces, and the app's opening
// pass over it. The field only draws while it is on screen, and with reduced
// motion it draws one still frame.

/**
 * How the surface's ground lies over the field so the content on it reads:
 * `center` keeps the middle (where centred content sits) close to the ground
 * and lets the field show toward the edges; `bottom` darkens it toward the
 * foot, under a header's text; `dim` washes the whole field back evenly;
 * `fade` and `even` lay no ground at all, so a see-through surface stays one:
 * the field itself runs out toward its foot, or is the same quiet one all over.
 */
export type AsciiScrim = "center" | "bottom" | "dim" | "fade" | "even";

/**
 * The app's fields draw at 30 fps: a rate that divides the display's 60 or
 * 120 Hz evenly, so every frame lasts as long as the last (the website's 24
 * fps lands on alternating two and three refreshes at 60 Hz, which judders).
 */
const BACKDROP_FPS = 30;

export function AsciiBackdrop({ theme, seed, scrim, fps = BACKDROP_FPS }: { theme: AsciiThemeName; seed: number; scrim: AsciiScrim; fps?: number }) {
  return (
    <div className="ascii-backdrop" aria-hidden="true">
      <AsciiField theme={theme} seed={seed} fps={fps} />
      <div className={`ascii-backdrop-scrim is-${scrim}`} />
    </div>
  );
}

/** The live field along the top of a page, running out into it behind what stands there. Its parent is the page's own ground. `quiet` is for a page that begins with words right away. */
export function PageField({ theme, seed, quiet = false }: { theme: AsciiThemeName; seed: number; quiet?: boolean }) {
  return <div className={`page-field ${quiet ? "is-quiet" : ""}`}><AsciiBackdrop theme={theme} seed={seed} scrim="fade" /></div>;
}

/** The whole opening, from the cover to the app, as on the website. */
const PASS_S = 1.4;
/** How long after its first frames the app is left to settle before the pass. */
const PASS_DELAY_MS = 180;
/** Past this, the cover goes whatever the field is doing. */
const STALL_MS = 5000;

/** The theme's solid window ground as #rrggbb, the only form a pass's cover takes. */
function coverColor(): string {
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;visibility:hidden;background:var(--opaque-bg, var(--bg))";
  document.body.appendChild(probe);
  const value = getComputedStyle(probe).backgroundColor;
  probe.remove();
  const channels = value.match(/\d+(\.\d+)?/g)?.slice(0, 3).map(Number);
  if (!channels || channels.length < 3) return "#0b0e14";
  return `#${channels.map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The app's opening on every launch: a band of the field sweeps diagonally
 * across a cover in the theme's ground and clears it cell by cell, uncovering
 * the app behind it. It never holds the app hostage: it ignores the pointer,
 * never shows with reduced motion, and a timer takes it away if the field
 * stalls. While it is up, the fields behind it wait to decode in.
 */
export function AppIntro() {
  const [reduced] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  // Read once the theme has set its colours (in a layout effect, after this
  // first render); until then the CSS paints the same ground.
  const [cover, setCover] = useState<string | null>(null);
  const [sweeping, setSweeping] = useState(false);
  const [gone, setGone] = useState(false);

  useEffect(() => {
    if (reduced) return;
    // The pass starts once the app has drawn its first frames and the launch
    // work behind them has had a moment, so it runs smoothly instead of
    // competing with it; the cover (CSS) stands until then.
    let timer: number | undefined;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        timer = window.setTimeout(() => setCover(coverColor()), PASS_DELAY_MS);
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [reduced]);

  useEffect(() => {
    if (reduced) return;
    const timer = window.setTimeout(() => setGone(true), STALL_MS);
    return () => window.clearTimeout(timer);
  }, [reduced]);

  useEffect(() => {
    if (reduced || gone) return;
    holdIntros(true);
    return () => holdIntros(false);
  }, [reduced, gone]);

  if (reduced || gone) return null;
  return (
    // The cover's own ground stands until the field's first frame, which covers the window whole.
    // The pass draws on every refresh of a display up to 120 Hz, so it sweeps smoothly on ProMotion.
    <div className={`app-intro${sweeping ? " is-sweeping" : ""}`} aria-hidden="true">
      {cover === null ? null : <AsciiField theme="violet" seed={3} introSeconds={PASS_S} fps={120} cover={cover} onStart={() => setSweeping(true)} onEnd={() => setGone(true)} />}
    </div>
  );
}
