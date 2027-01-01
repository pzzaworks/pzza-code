// Actions of a tile's header asked for from elsewhere (the command palette).

export type TileActionKind = "rename" | "move" | "terminate";
export interface TileActionRequest { tileId: string; kind: TileActionKind }

const listeners = new Set<(request: TileActionRequest) => void>();

export function onTileAction(listener: (request: TileActionRequest) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function requestTileAction(tileId: string, kind: TileActionKind): void {
  for (const listener of listeners) listener({ tileId, kind });
}
