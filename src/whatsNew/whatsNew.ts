import { create } from "zustand";
import type { Release } from "./releaseLog";
import { compareVersions } from "./versions";

// When the What's new window opens: once after an update, with what came since
// the version last seen, and on request with every release there was.

const SEEN_KEY = "pzza.whatsNew.seen";
// The last version without this window: an install that never saw it starts from there.
const BEFORE_THIS = "0.3.27";
// The opening animation finishes and the window settles first.
const START_DELAY_MS = 1900;

interface WhatsNewState {
  releases: readonly Release[] | null;
  /** With the list of versions beside the pages. */
  browse: boolean;
  close: () => void;
}
export const useWhatsNew = create<WhatsNewState>((set) => ({ releases: null, browse: false, close: () => set({ releases: null }) }));

const loadLog = () => import("./releaseLog");

/**
 * On launch: shows what an update brought, once. A fresh install has nothing to
 * compare with, so it only notes where it starts. Returns a cancel.
 */
export function startWhatsNew(freshInstall: boolean, ready: (run: () => void) => void): () => void {
  let seen: string | null;
  try { seen = localStorage.getItem(SEEN_KEY); } catch { return () => {}; }
  const remember = () => { try { localStorage.setItem(SEEN_KEY, __APP_VERSION__); } catch { /* shown again next time */ } };
  if (freshInstall || compareVersions(seen ?? BEFORE_THIS, __APP_VERSION__) >= 0) {
    if (seen === null) remember();
    return () => {};
  }
  let cancelled = false;
  const timer = window.setTimeout(() => {
    void loadLog().then(({ pagesOf, releasesSince }) => {
      const releases = releasesSince(seen ?? BEFORE_THIS, __APP_VERSION__);
      if (cancelled) return;
      if (!pagesOf(releases).length) { remember(); return; }
      ready(() => { remember(); useWhatsNew.setState({ releases, browse: false }); });
    }, () => { /* its code did not load; the next launch tries again */ });
  }, START_DELAY_MS);
  return () => { cancelled = true; window.clearTimeout(timer); };
}

/** From Settings and the command palette: this version and every one before it. */
export function showWhatsNew(): void {
  void loadLog().then(({ releasesSince }) => useWhatsNew.setState({ releases: releasesSince("0.0.0", __APP_VERSION__), browse: true }), () => { /* Show can be pressed again */ });
}
