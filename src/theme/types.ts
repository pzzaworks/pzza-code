// Terminal colors and shared interface tokens for each appearance.

export interface TerminalPalette {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  // Text color inside a selection; unset keeps selected text in its own colors.
  selectionForeground?: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export interface ChromePalette {
  bg: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  controlBorder: string;
  // Translucent text-tinted lines, so they read the same on any surface
  // (solid or glass): row and section separators, container and floating
  // surface edges, and resting control edges.
  divider: string;
  hairline: string;
  hairlineStrong: string;
  input: string;
  hover: string;
  selected: string;
  selectedText: string;
  // The edge that marks a selected row or option against its surroundings.
  selectedEdge: string;
  // Unfilled part of meters, progress bars and slider rails.
  track: string;
  focusRing: string;
  inactiveOverlay: string;
  focusOverlay: string;
  text: string;
  muted: string;
  accent: string;
  accentText: string;
  success: string;
  warning: string;
  danger: string;
}

export type ThemeAppearance = "dark" | "light";
export interface Theme {
  id: string;
  name: string;
  appearance: ThemeAppearance;
  terminal: TerminalPalette;
  chrome: ChromePalette;
}

// ---- color helpers ----
function clamp(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}
function toRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const v =
    h.length === 3
      ? h
          .split("")
          .map((c) => c + c)
          .join("")
      : h;
  return [
    parseInt(v.slice(0, 2), 16),
    parseInt(v.slice(2, 4), 16),
    parseInt(v.slice(4, 6), 16),
  ];
}
function toHex(r: number, g: number, b: number): string {
  return "#" + [r, g, b].map((n) => clamp(n).toString(16).padStart(2, "0")).join("");
}
// Linear blend: t=0 -> a, t=1 -> b.
export function mix(a: string, b: string, t: number): string {
  const [ar, ag, ab] = toRgb(a);
  const [br, bg, bb] = toRgb(b);
  return toHex(ar + (br - ar) * t, ag + (bg - ag) * t, ab + (bb - ab) * t);
}
export function luminance(hex: string): number {
  const [r, g, b] = toRgb(hex).map((n) => {
    const channel = n / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
// A color at a given opacity, as rgb(r g b / a%).
function translucent(hex: string, percent: number): string {
  const [r, g, b] = toRgb(hex);
  return `rgb(${r} ${g} ${b} / ${percent}%)`;
}

// Neutral gray with the same relative luminance, so every contrast ratio the
// theme was tuned for survives. Accepts #rgb/#rrggbb and rgb(r g b / a).
export function grayscale(color: string): string {
  const rgb = /^rgb\((\d+) (\d+) (\d+)( \/ [^)]+)?\)$/.exec(color);
  const hex = rgb ? toHex(Number(rgb[1]), Number(rgb[2]), Number(rgb[3])) : color;
  if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) return color;
  const y = luminance(hex);
  const channel = 255 * (y <= 0.0031308 ? y * 12.92 : 1.055 * y ** (1 / 2.4) - 0.055);
  const gray = clamp(channel);
  return rgb ? `rgb(${gray} ${gray} ${gray}${rgb[4] ?? ""})` : toHex(gray, gray, gray);
}

// Grayscale mode: the tinted interface turns neutral; status colors keep
// their meaning and are left alone.
export function grayscaleChrome(c: ChromePalette): ChromePalette {
  const keep = new Set<keyof ChromePalette>(["success", "warning", "danger"]);
  const next = { ...c };
  for (const key of Object.keys(c) as (keyof ChromePalette)[]) if (!keep.has(key)) next[key] = grayscale(c[key]);
  return next;
}

export function contrastRatio(foreground: string, background: string): number {
  const values = [luminance(foreground), luminance(background)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
}

/**
 * `color` where it reads on every one of `surfaces`, else the nearest shade
 * that does: many schemes print text their own background nearly swallows. It
 * goes darker in a light theme and lighter in a dark one, no further than
 * `ratio` asks.
 */
export function readable(color: string, surfaces: readonly string[], ratio: number, appearance: ThemeAppearance): string {
  const reads = (shade: string) => surfaces.every((surface) => contrastRatio(shade, surface) >= ratio);
  if (reads(color)) return color;
  const end = appearance === "light" ? "#000000" : "#ffffff";
  let from = 0;
  let to = 1;
  for (let step = 0; step < 7; step++) {
    const middle = (from + to) / 2;
    if (reads(mix(color, end, middle))) to = middle;
    else from = middle;
  }
  return mix(color, end, to);
}
// Contrast of body text, which keeps secondary text a step behind it, and of
// secondary text, also on a hovered row. Status colors stop short of that, on a panel
// only: any further and a red turns pink.
const BODY_CONTRAST = 7;
// Secondary text also sits on tinted boxes and see-through panels, which take
// some of its contrast: it starts a step above what it must keep there.
const MUTED_CONTRAST = 5.2;
const STATUS_CONTRAST = 4.9;

// Text on an accent fill: white when it reads, else the darkest of the
// theme's own background and black.
function onAccent(accent: string, background: string): string {
  if (contrastRatio("#ffffff", accent) >= 4.5) return "#ffffff";
  return contrastRatio(background, accent) >= 4.5 ? background : "#000000";
}

// PzzaCode Light's interface: panels sit a notch below white with a cool
// tint; only fields come close to it.
export const PZZACODE_LIGHT_CHROME: ChromePalette = {
  bg: "#f2f4f6",
  surface: "#f9fafb",
  surfaceAlt: "#eaedf0",
  border: "#d1d9e0",
  controlBorder: "#78828e",
  divider: translucent("#1f2328", 7),
  hairline: translucent("#1f2328", 10),
  hairlineStrong: translucent("#1f2328", 16),
  input: "#fbfcfd",
  hover: "#e4e8ec",
  selected: "#c4d9f5",
  selectedText: "#0550ae",
  selectedEdge: "#3a87dd",
  track: "#bfc8d2",
  focusRing: "#0969da",
  inactiveOverlay: "rgb(31 35 40 / 0%)",
  focusOverlay: "rgb(89 99 110 / 20%)",
  text: "#1f2328",
  muted: "#545e69",
  accent: "#0969da",
  accentText: "#ffffff",
  success: "#1a6334",
  warning: "#785000",
  danger: "#b4232d",
};

// Light surfaces, text and control boundaries have distinct semantic roles.
// Interface colors for a theme, derived from its terminal palette.
export function deriveChrome(t: TerminalPalette, appearance: ThemeAppearance): ChromePalette {
  const bg = t.background;
  const fg = t.foreground;
  if (appearance === "light") {
    // Panels a notch darker than the terminal, fields close to it; lines and
    // control edges keep the same contrast steps as PzzaCode Light.
    const page = mix(bg, fg, 0.06);
    const hover = mix(bg, fg, 0.12);
    const secondary = (color: string) => readable(color, [page, hover], MUTED_CONTRAST, appearance);
    const status = (color: string) => readable(color, [page], STATUS_CONTRAST, appearance);
    const tint = status(t.blue);
    const selected = mix(bg, t.blue, 0.24);
    return {
      bg: page,
      surface: mix(bg, fg, 0.025),
      surfaceAlt: mix(bg, fg, 0.1),
      border: mix(bg, fg, 0.18),
      controlBorder: mix(bg, fg, 0.56),
      divider: translucent(fg, 7),
      hairline: translucent(fg, 10),
      hairlineStrong: translucent(fg, 16),
      input: mix(bg, fg, 0.01),
      hover,
      selected,
      selectedText: readable(mix(t.blue, fg, 0.3), [selected], MUTED_CONTRAST, appearance),
      selectedEdge: mix(bg, t.blue, 0.75),
      track: mix(bg, fg, 0.24),
      focusRing: tint,
      inactiveOverlay: "rgb(31 35 40 / 0%)",
      focusOverlay: "rgb(89 99 110 / 20%)",
      text: readable(fg, [page], BODY_CONTRAST, appearance),
      muted: secondary(mix(fg, bg, 0.3)),
      accent: tint,
      accentText: onAccent(tint, bg),
      success: status(t.green),
      warning: status(t.yellow),
      danger: status(t.red),
    };
  }
  const surface = mix(bg, fg, 0.045);
  const hover = mix(bg, fg, 0.14);
  const text = readable(fg, [surface], BODY_CONTRAST, appearance);
  const secondary = (color: string) => readable(color, [bg, hover], MUTED_CONTRAST, appearance);
  const status = (color: string) => readable(color, [surface], STATUS_CONTRAST, appearance);
  return {
    bg,
    surface,
    surfaceAlt: mix(bg, fg, 0.11),
    // Lines stay quiet but readable; control boundaries reach 3:1 on fields
    // and panels, as in the light palette.
    border: mix(bg, fg, 0.24),
    controlBorder: mix(bg, fg, 0.51),
    divider: translucent(fg, 8),
    hairline: translucent(fg, 12),
    hairlineStrong: translucent(fg, 18),
    input: mix(bg, fg, 0.08),
    hover,
    selected: mix(bg, fg, 0.17),
    selectedText: text,
    selectedEdge: mix(bg, fg, 0.32),
    track: mix(bg, fg, 0.11),
    focusRing: "#8f9aab",
    inactiveOverlay: "rgb(0 0 0 / 26%)",
    focusOverlay: "rgb(27 36 52 / 30%)",
    text,
    // Secondary text reads even on a hovered row; the neutral button
    // fill separates from panels at 3:1 with white text above 6:1.
    muted: secondary(mix(fg, bg, 0.27)),
    accent: "#5f636c",
    accentText: "#ffffff",
    success: status(t.green),
    warning: status(t.yellow),
    danger: status(t.red),
  };
}

// High contrast: the dark interface with its usual lines and edges, stronger
// secondary text, and the theme's own hue on focus, selection and filled
// buttons (with black text on them).
export function highContrastChrome(t: TerminalPalette, hue: string): ChromePalette {
  const bg = t.background;
  const fg = t.foreground;
  return {
    ...deriveChrome(t, "dark"),
    selected: mix(bg, hue, 0.28),
    selectedText: fg,
    selectedEdge: mix(bg, hue, 0.6),
    focusRing: hue,
    muted: mix(fg, bg, 0.14),
    accent: hue,
    accentText: onAccent(hue, bg),
  };
}

// Keep text opaque and preserve role hierarchy until the deliberate maximum.
// Surfaces and inverse-control colors are handled separately from body text.
export function textVisibilityVars(c: ChromePalette, appearance: Theme["appearance"], value: number): Record<string, string> {
  const amount = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) / 100 : 0;
  const target = appearance === "dark" ? "#ffffff" : "#000000";
  const body = amount ** 1.2;
  const secondary = amount ** 1.5;
  // The accent is a button fill first, in dark themes a grey close to the
  // panel: as text it goes as far as it takes to read there. Secondary text
  // does the same for a chosen row.
  const accentInk = readable(c.accent, [c.bg, c.surface, c.surfaceAlt], MUTED_CONTRAST, appearance);
  const selectedMuted = readable(c.muted, [c.selected, c.surfaceAlt, mix(c.surface, c.text, 0.1)], MUTED_CONTRAST, appearance);
  return {
    "--text": amount ? mix(c.text, target, body) : c.text,
    "--muted": amount ? mix(c.muted, target, secondary) : c.muted,
    "--heading-text": amount ? mix(c.text, target, amount) : c.text,
    "--visibility-settings-muted": mix(appearance === "light" ? c.muted : readable(mix(c.surface, c.text, 0.68), [c.surface, c.surfaceAlt], MUTED_CONTRAST, appearance), target, secondary),
    "--accent-foreground": amount ? mix(accentInk, target, body) : accentInk,
    "--selected-muted": amount ? mix(selectedMuted, target, secondary) : selectedMuted,
    "--selected-text": amount ? mix(c.selectedText, target, body) : c.selectedText,
    "--success-foreground": amount ? mix(c.success, target, body) : c.success,
    "--warning-foreground": amount ? mix(c.warning, target, body) : c.warning,
    "--danger-foreground": amount ? mix(c.danger, target, body) : c.danger,
  };
}

// The fill of a window's main button: the accent where it stands out from the
// panel. In most dark themes it is a grey that reads as a disabled button
// there, so those turn the text and background colors around.
const PRIMARY_CONTRAST = 4;
export function primaryFill(c: ChromePalette): { fill: string; text: string } {
  return contrastRatio(c.accent, c.surface) >= PRIMARY_CONTRAST ? { fill: c.accent, text: c.accentText } : { fill: c.text, text: c.bg };
}

export function chromeToCssVars(c: ChromePalette): Record<string, string> {
  const primary = primaryFill(c);
  return {
    "--bg": c.bg,
    "--surface": c.surface,
    "--surface-alt": c.surfaceAlt,
    "--border": c.border,
    "--control-border": c.controlBorder,
    "--divider": c.divider,
    "--hairline": c.hairline,
    "--hairline-strong": c.hairlineStrong,
    "--input": c.input,
    "--hover": c.hover,
    "--selected": c.selected,
    "--selected-text": c.selectedText,
    "--selected-edge": c.selectedEdge,
    "--track": c.track,
    "--focus-ring": c.focusRing,
    "--inactive-overlay": c.inactiveOverlay,
    "--focus-overlay": c.focusOverlay,
    "--text": c.text,
    "--muted": c.muted,
    "--accent": c.accent,
    "--accent-text": c.accentText,
    "--primary": primary.fill,
    "--primary-text": primary.text,
    "--success": c.success,
    "--warning": c.warning,
    "--danger": c.danger,
  };
}
