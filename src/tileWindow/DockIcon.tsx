import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import AsciiField, { type AsciiThemeName } from "../help/generated/kit/components/home/AsciiField";
import "../ui/AsciiBackdrop.css";

// A detached session window is an app of its own in the Dock
// (src-tauri/src/tile_window.rs), and its icon is drawn here: the app's mark
// on a frame of the session's own ASCII field, so each session's icon differs
// from the others'. The field is drawn once where the page can see it but the
// user cannot, read when its intro has played, and the icon goes to the
// process as PNG bytes. A still frame: a Dock icon that never stops moving
// would cost the whole time it is open.

/** The colourful themes: graphite is mostly dark ground, which reads as a blank icon. */
const THEMES: readonly AsciiThemeName[] = ["violet", "cobalt", "ember"];
/** The field's size on the page (CSS pixels); read at the display's density. */
const FIELD = 440;
/** When the field's intro has played (its 1.6s decode-in, and a margin). */
const SETTLE_MS = 2400;
/** The icon's canvas and the body of a macOS app icon on it (the 1024px template). */
const ICON = 1024;
const BODY = { inset: 100, size: 824 };
/** The mark's size on the body, as on the app's own icon (src-tauri/icons). */
const MARK = 0.82;

/** A stable field for a session: its theme and seed come from its id. */
function fieldFor(tileId: string): { theme: AsciiThemeName; seed: number } {
  let hash = 2166136261;
  for (let index = 0; index < tileId.length; index++) hash = Math.imul(hash ^ tileId.charCodeAt(index), 16777619);
  const value = hash >>> 0;
  return { theme: THEMES[value % THEMES.length], seed: 40 + (value % 997) };
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The app mark could not be loaded."));
    image.src = src;
  });
}

/**
 * The body's outline: Apple's icon shape, a square whose corners ease into
 * its straight sides (continuous curvature) rather than a rounded square's
 * arcs. The curves are the well-known approximation of Apple's own corner
 * (as PaintCode publishes it), at the macOS template's radius (185 of 824).
 */
const CORNER = 185 / 824;
function squircle(context: CanvasRenderingContext2D, left: number, top: number, size: number): void {
  const right = left + size;
  const bottom = top + size;
  const r = size * CORNER;
  const at = (value: number) => value * r;
  context.beginPath();
  context.moveTo(left + at(1.52866), top);
  context.lineTo(right - at(1.52866), top);
  context.bezierCurveTo(right - at(1.08849), top, right - at(0.8684), top, right - at(0.66993), top + at(0.06549));
  context.bezierCurveTo(right - at(0.36745), top + at(0.16418), right - at(0.16418), top + at(0.36745), right - at(0.06549), top + at(0.66993));
  context.bezierCurveTo(right, top + at(0.8684), right, top + at(1.08849), right, top + at(1.52866));
  context.lineTo(right, bottom - at(1.52866));
  context.bezierCurveTo(right, bottom - at(1.08849), right, bottom - at(0.8684), right - at(0.06549), bottom - at(0.66993));
  context.bezierCurveTo(right - at(0.16418), bottom - at(0.36745), right - at(0.36745), bottom - at(0.16418), right - at(0.66993), bottom - at(0.06549));
  context.bezierCurveTo(right - at(0.8684), bottom, right - at(1.08849), bottom, right - at(1.52866), bottom);
  context.lineTo(left + at(1.52866), bottom);
  context.bezierCurveTo(left + at(1.08849), bottom, left + at(0.8684), bottom, left + at(0.66993), bottom - at(0.06549));
  context.bezierCurveTo(left + at(0.36745), bottom - at(0.16418), left + at(0.16418), bottom - at(0.36745), left + at(0.06549), bottom - at(0.66993));
  context.bezierCurveTo(left, bottom - at(0.8684), left, bottom - at(1.08849), left, bottom - at(1.52866));
  context.lineTo(left, top + at(1.52866));
  context.bezierCurveTo(left, top + at(1.08849), left, top + at(0.8684), left + at(0.06549), top + at(0.66993));
  context.bezierCurveTo(left + at(0.16418), top + at(0.36745), left + at(0.36745), top + at(0.16418), left + at(0.66993), top + at(0.06549));
  context.bezierCurveTo(left + at(0.8684), top, left + at(1.08849), top, left + at(1.52866), top);
  context.closePath();
}

async function drawIcon(field: HTMLCanvasElement): Promise<Uint8Array | null> {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = ICON;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const { inset, size } = BODY;
  const mark = await loadImage("/pzzacode.svg");

  context.save();
  squircle(context, inset, inset, size);
  context.clip();
  context.fillStyle = "#0b0e14";
  context.fillRect(inset, inset, size, size);
  context.drawImage(field, inset, inset, size, size);
  // The mark reads over any field.
  context.fillStyle = "rgb(11 14 20 / 38%)";
  context.fillRect(inset, inset, size, size);
  const side = size * MARK;
  context.drawImage(mark, inset + (size - side) / 2, inset + (size - side) / 2, side, side);
  context.restore();

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

/** Draws this tile process's Dock icon once, then renders nothing. */
export function DockIcon({ tileId }: { tileId: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState(false);
  const { theme, seed } = fieldFor(tileId);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const field = host.current?.querySelector("canvas");
      if (!field || cancelled) return;
      void drawIcon(field)
        .then((png) => (png && !cancelled ? invoke("tile_window_set_icon", png) : undefined))
        .catch(() => { /* The process keeps the app's own icon. */ })
        .finally(() => { if (!cancelled) setDrawn(true); });
    }, SETTLE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [tileId]);

  if (drawn) return null;
  // The field only draws while on screen, so one pixel of it is, at the
  // window's left edge behind the page; the rest is past the edge.
  return (
    <div
      ref={host}
      className="ascii-backdrop"
      aria-hidden="true"
      style={{ position: "fixed", left: 1 - FIELD, top: 0, right: "auto", bottom: "auto", width: FIELD, height: FIELD, zIndex: -1, pointerEvents: "none" }}
    >
      <AsciiField theme={theme} seed={seed} fps={30} />
    </div>
  );
}
