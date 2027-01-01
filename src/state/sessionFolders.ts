import { useMemo } from "react";
import { create } from "zustand";
import { useStore } from "./store";

/** The folder each remote session is in, by "host::session", as its device last said (remoteSessions.ts). */
export const useRemoteFolders = create<{ folders: Record<string, string> }>(() => ({ folders: {} }));

/**
 * The folder every known session is in now, keyed as `tileFolder` looks it up:
 * by name on the connected device, by "host::session" on another, so two
 * sessions of one name on two devices never share a folder.
 */
export function sessionFolders(sessions: readonly { name: string; path?: string | null }[], remote: Readonly<Record<string, string>>): ReadonlyMap<string, string> {
  const folders = new Map(Object.entries(remote));
  for (const session of sessions) if (session.path) folders.set(session.name, session.path);
  return folders;
}

export function useSessionFolders(): ReadonlyMap<string, string> {
  const sessions = useStore((state) => state.allSessions);
  const remote = useRemoteFolders((state) => state.folders);
  return useMemo(() => sessionFolders(sessions, remote), [sessions, remote]);
}
