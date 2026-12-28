import { invoke } from "@tauri-apps/api/core";
import { HAS_TAURI } from "./tauriEnv";

/**
 * Saves text as a file where the user chooses: the native save panel, or a
 * download in a browser. Resolves to false when the panel was cancelled.
 */
export async function saveTextFile(name: string, text: string): Promise<boolean> {
  if (HAS_TAURI) return invoke<boolean>("save_text_file", { name, contents: text });
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

/** A name's safe form in a file name: no path separators, no leading dots. */
export const fileNamePart = (name: string): string => name.replace(/[/\\:\u0000-\u001f\u007f]+/g, "-").replace(/^[.\s]+/, "").trim().slice(0, 80) || "Untitled";
