import { useStore } from "../state/store";
import { TILE_WINDOW_LOCAL_ACTIONS, TILE_WINDOW_MAIN_ACTIONS, type TileWindowAction } from "../tileWindows";

type StoreState = ReturnType<typeof useStore.getState>;
type Action = (...args: unknown[]) => unknown;

/**
 * In a detached session window: every store action it takes also runs in the
 * main window, which saves it and shows it in the grid; the window runs it
 * too, so its own view answers at once, until the main window's next state
 * confirms it. The window's own actions (which tile is active, what it sees)
 * stay here; the ones that read the devices and save what they find run only
 * in the main window. An action another action calls is not sent again: the
 * main window runs the outer one, which makes the same call.
 */
export function bridgeStoreToMain(send: (action: TileWindowAction) => void): void {
  let depth = 0;
  const bridged: Record<string, Action> = {};
  for (const [name, value] of Object.entries(useStore.getState())) {
    if (typeof value !== "function" || TILE_WINDOW_LOCAL_ACTIONS.has(name)) continue;
    const run = value as Action;
    bridged[name] = TILE_WINDOW_MAIN_ACTIONS.has(name)
      ? (...args) => {
        if (depth === 0) send({ name, args });
        return Promise.resolve();
      }
      : (...args) => {
        if (depth === 0) send({ name, args });
        depth++;
        try {
          return run(...args);
        } finally {
          depth--;
        }
      };
  }
  useStore.setState(bridged as Partial<StoreState>);
}
