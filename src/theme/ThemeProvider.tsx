import { useEffect, useLayoutEffect } from "react";
import { useStore } from "../state/store";
import { HAS_TAURI } from "../tauriEnv";
import { setNativeTransparency } from "../nativeAppearance";
import { useActiveTheme } from "./useActiveTheme";
import { chromeToCssVars, grayscale, grayscaleChrome, textVisibilityVars } from "./types";

const SETUP_BLUR_RADIUS = 40;

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const theme = useActiveTheme();
  const transparent = useStore((s) => s.semiTransparent);
  const gray = useStore((s) => s.grayscale);
  const options = useStore((s) => s.transparencyOptions);
  // Setup sits straight on the desktop (the app behind it is hidden), so it
  // always blurs it, and more than the panels' own setting.
  const setupVisible = useStore((s) => s.setupVisible);
  const nativeBlurRadius = !transparent ? 0 : setupVisible ? Math.max(SETUP_BLUR_RADIUS, options.desktopBlurRadius) : options.desktopBlur ? options.desktopBlurRadius : 0;

  useEffect(() => {
    let alive = true;
    if (!HAS_TAURI) {
      useStore.getState().setTransparencyNotice(transparent ? "In the browser, blur applies inside the page. Desktop blur is available in the supported desktop app." : null);
      return;
    }
    let timer: number;
    const applyNow = () => {
      window.clearTimeout(timer);
      void setNativeTransparency(transparent, nativeBlurRadius).then((result) => {
        if (alive) useStore.getState().setTransparencyNotice(result.reason ?? null);
      }).catch(() => {
        if (alive) useStore.getState().setTransparencyNotice("Desktop blur is unavailable. Translucent app surfaces are still enabled.");
      });
    };
    const apply = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(applyNow, 80);
    };
    apply();
    // A full-screen transition changes native corner clipping as well as size.
    const isMac = /mac/i.test(navigator.platform || navigator.userAgent);
    if (isMac) window.addEventListener("resize", apply);
    // The compositor keeps the background blur on the window's current
    // surface only: activation, Space or display changes and being ordered
    // back in can drop it silently, leaving windows behind sharp through the
    // glass. Re-apply on those transitions: at once when the window comes back,
    // so a dropped blur is not left visible, and coalesced (the timer above)
    // while it moves or resizes.
    const reapplyWhenVisible = () => { if (document.visibilityState === "visible") applyNow(); };
    const unlisteners: Promise<() => void>[] = [];
    if (isMac && nativeBlurRadius > 0) {
      document.addEventListener("visibilitychange", reapplyWhenVisible);
      unlisteners.push(import("@tauri-apps/api/window").then(({ getCurrentWindow }) => {
        const native = getCurrentWindow();
        return Promise.all([
          native.onFocusChanged(({ payload: focused }) => { if (focused) applyNow(); }),
          native.onScaleChanged(applyNow),
          native.onMoved(apply),
        ]).then((stops) => () => stops.forEach((stop) => stop()));
      }).catch(() => () => undefined));
    }
    return () => {
      alive = false;
      window.clearTimeout(timer);
      if (isMac) window.removeEventListener("resize", apply);
      document.removeEventListener("visibilitychange", reapplyWhenVisible);
      unlisteners.forEach((pending) => void pending.then((stop) => stop()));
    };
  }, [transparent, nativeBlurRadius]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const derived = theme.chrome;
    const chrome = gray ? grayscaleChrome(derived) : derived;
    const terminalBackground = gray ? grayscale(theme.terminal.background) : theme.terminal.background;
    const visibility = transparent ? options.textVisibility : 0;
    const vars = { ...chromeToCssVars(chrome), ...textVisibilityVars(chrome, theme.appearance, visibility) };
    root.style.setProperty("--opaque-bg", chrome.bg);
    root.style.setProperty("--opaque-surface", chrome.surface);
    root.style.setProperty("--opaque-surface-alt", chrome.surfaceAlt);
    root.style.setProperty("--terminal-bg", transparent ? "transparent" : terminalBackground);
    root.style.setProperty("--surface-blur", `${options.blur}px`);
    root.style.setProperty("--surface-saturation", `${options.saturation}%`);
    root.style.setProperty("--app-bg", transparent ? `color-mix(in srgb, ${chrome.bg} ${options.opacity}%, transparent)` : chrome.bg);
    const opacity = options.surfaceOpacity / 100;
    const alpha: Record<string, number> = { "--bg": opacity, "--surface": opacity, "--surface-alt": Math.min(1, opacity + 0.06) };
    for (const [key, value] of Object.entries(vars)) {
      root.style.setProperty(key, transparent && alpha[key] ? `color-mix(in srgb, ${value} ${alpha[key] * 100}%, transparent)` : value);
    }
    root.style.colorScheme = theme.appearance;
    root.dataset.appearance = theme.appearance;
    root.dataset.transparency = transparent ? "on" : "off";
    root.dataset.grayscale = gray ? "on" : "off";
    root.dataset.textVisibility = visibility > 0 ? "on" : "off";
    root.dataset.native = String(HAS_TAURI);
  }, [theme, transparent, gray, options]);

  // One spacing for the window edge, the canvas and between tiles; at 0 the
  // tiles join edge to edge (data-space="0" switches to shared borders).
  const spacing = useStore((s) => s.spacing);
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--space", `${spacing}px`);
    root.dataset.space = String(spacing);
  }, [spacing]);

  return <>{children}</>;
}
