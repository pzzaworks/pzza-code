import { getCurrentWindow } from "@tauri-apps/api/window";
import { HAS_TAURI } from "./tauriEnv";

// Which window this page runs in: the main window, or a detached session
// window showing one tile (src-tauri/src/tile_window.rs). A detached window's
// label is `tile-` + its tile id's UTF-8 bytes in hex, so the page knows its
// tile before anything renders.

const TILE_LABEL_PREFIX = "tile-";

/** The native window label of a tile's detached window. */
export function tileWindowLabel(tileId: string): string {
  const hex = Array.from(new TextEncoder().encode(tileId), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${TILE_LABEL_PREFIX}${hex}`;
}

/** The tile a detached window label belongs to, else null. */
export function tileIdOfLabel(label: string): string | null {
  if (!label.startsWith(TILE_LABEL_PREFIX)) return null;
  const hex = label.slice(TILE_LABEL_PREFIX.length);
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function currentLabel(): string | null {
  if (!HAS_TAURI) return null;
  try {
    return getCurrentWindow().label;
  } catch {
    return null;
  }
}

/**
 * The tile this page shows when it runs in a detached session window, else
 * null. Such a page shows its tile and keeps nothing: the main window owns
 * every saved setting and sends it what it needs (src/tileWindows.ts).
 */
export const TILE_WINDOW_TILE_ID: string | null = (() => {
  const label = currentLabel();
  return label ? tileIdOfLabel(label) : null;
})();

/** Where a tile's detached window last was; the main window keeps it (tileWindows). */
export const tileWindowFrameKey = (tileId: string) => `pzza.tileWindowFrame.${tileId}`;

/** Keeps a renamed tile's window frame under its new id. */
export function moveTileWindowFrame(from: string, to: string): void {
  try {
    const frame = localStorage.getItem(tileWindowFrameKey(from));
    localStorage.removeItem(tileWindowFrameKey(from));
    if (frame !== null) localStorage.setItem(tileWindowFrameKey(to), frame);
  } catch {
    /* The window opens centred instead. */
  }
}
