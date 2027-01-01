import { useMemo } from "react";
import type { Extension } from "@codemirror/state";
import { tags as t } from "@lezer/highlight";
import { createTheme } from "@uiw/codemirror-themes";
import { githubDark, githubLight } from "@uiw/codemirror-theme-github";
import { mix, readable } from "./types";
import type { Theme } from "./types";
import { useActiveTheme } from "./useActiveTheme";

// PzzaCode's own themes keep the GitHub editor colors they were tuned with;
// every other theme gets an editor built from its terminal palette, so code
// reads in the same colors as the terminal next to it.
// Keyed by the colors the editor uses, so renaming a theme or changing its
// background reuses the editor theme; a few recent ones are kept.
const editors = new Map<string, Extension>();
const EDITORS_KEPT = 24;
const TEXT_CONTRAST = 4.5;
const CODE_CONTRAST = 3;
const LINE_NUMBER_CONTRAST = 2.5;

function paletteEditor(theme: Theme): Extension {
  const p = theme.terminal;
  const light = theme.appearance === "light";
  const comment = light ? mix(p.foreground, p.background, 0.45) : p.brightBlack;
  // Some schemes print comments, or nearly everything, in a shade close to their
  // background: fine for a prompt, not for reading code.
  const ink = (color: string, ratio = CODE_CONTRAST) => readable(color, [p.background], ratio, theme.appearance);
  return createTheme({
    theme: theme.appearance,
    settings: {
      background: p.background,
      foreground: ink(p.foreground, TEXT_CONTRAST),
      caret: p.cursor,
      selection: p.selectionBackground,
      selectionMatch: mix(p.background, p.yellow, 0.22),
      lineHighlight: mix(p.background, p.foreground, light ? 0.04 : 0.05),
      gutterBackground: p.background,
      gutterForeground: ink(mix(p.foreground, p.background, 0.55), LINE_NUMBER_CONTRAST),
      gutterActiveForeground: p.foreground,
      gutterBorder: "transparent",
    },
    styles: [
      { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: ink(comment), fontStyle: "italic" },
      { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword, t.definitionKeyword, t.modifier], color: ink(p.magenta) },
      { tag: [t.string, t.special(t.string), t.regexp, t.character], color: ink(p.green) },
      { tag: [t.number, t.bool, t.null, t.atom, t.unit], color: ink(p.yellow) },
      { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: ink(p.blue) },
      { tag: [t.typeName, t.className, t.namespace, t.tagName, t.standard(t.tagName)], color: ink(p.cyan) },
      { tag: [t.propertyName, t.attributeName, t.labelName], color: ink(p.brightBlue) },
      { tag: [t.definition(t.variableName), t.self, t.special(t.variableName)], color: ink(p.red) },
      { tag: [t.operator, t.punctuation, t.separator, t.bracket, t.angleBracket], color: ink(mix(p.foreground, p.background, 0.25)) },
      { tag: [t.meta, t.annotation, t.processingInstruction], color: ink(p.brightMagenta) },
      { tag: [t.escape, t.link, t.url], color: ink(p.brightCyan) },
      { tag: t.heading, color: ink(p.blue), fontWeight: "bold" },
      { tag: t.emphasis, fontStyle: "italic" },
      { tag: t.strong, fontWeight: "bold" },
      { tag: t.strikethrough, textDecoration: "line-through" },
      { tag: t.invalid, color: ink(p.brightRed) },
      { tag: [t.inserted], color: ink(p.green) },
      { tag: [t.deleted], color: ink(p.red) },
      { tag: [t.changed], color: ink(p.yellow) },
    ],
  });
}

export function editorThemeFor(theme: Theme): Extension {
  if (theme.id === "pzzacode") return githubDark;
  if (theme.id === "pzzacode-light") return githubLight;
  const key = `${theme.appearance}:${JSON.stringify(theme.terminal)}`;
  let editor = editors.get(key);
  if (!editor) {
    editor = paletteEditor(theme);
    if (editors.size >= EDITORS_KEPT) editors.delete(editors.keys().next().value as string);
    editors.set(key, editor);
  }
  return editor;
}

/** The CodeMirror theme for the theme the app shows. */
export function useEditorTheme(): Extension {
  const theme = useActiveTheme();
  return useMemo(() => editorThemeFor(theme), [theme]);
}
