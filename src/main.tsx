import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { IntegrationMaintenance } from "./IntegrationMaintenance";
import { preloadForFirstWindow } from "./lazySurfaces";
import { installSounds, playOpening } from "./sound/sounds";
import { useDictation } from "./state/dictation";
import { useNotifications } from "./state/notifications";
import { startLocalSessionGuard, useSessionRefresh } from "./state/sessionRefresh";
import { startRemoteSessionGuard } from "./state/remoteSessions";
import { watchLocalSessionWork } from "./state/localSessionWork";
import { connectTileWindow, TileWindowApp } from "./tileWindow/TileWindowApp";
import { keepFocusOnBackdropPress } from "./ui/backdropFocus";
import { keepCompositionKeys } from "./ui/composition";
import { ErrorBoundary } from "./ui/ErrorBoundary";
import { TILE_WINDOW_TILE_ID } from "./windowRole";
import "./styles/global.css";

const root = ReactDOM.createRoot(document.getElementById("root")!);
keepCompositionKeys();
keepFocusOnBackdropPress();
// Never over someone's dictation, nor while alerts are paused.
installSounds(() => useDictation.getState().recording?.phase === "listening" || useNotifications.getState().preferences.mutedUntil > Date.now());

if (TILE_WINDOW_TILE_ID !== null) {
  connectTileWindow(TILE_WINDOW_TILE_ID);
  // A detached session window shows its one tile; the main window does
  // everything else, guards and upkeep included (see src/tileWindows.ts).
  root.render(
    <React.StrictMode>
      <ErrorBoundary label="PzzaCode" variant="screen">
        <TileWindowApp tileId={TILE_WINDOW_TILE_ID} />
      </ErrorBoundary>
    </React.StrictMode>,
  );
} else {
  // Quit, window close and restarts wait while local sessions are refreshed or
  // restored, including the launch check that starts right below.
  watchLocalSessionWork(useSessionRefresh);

  // Before any tile can attach: sessions a replaced terminal server lost come
  // back first (see sessionRefresh).
  startLocalSessionGuard();
  startRemoteSessionGuard();

  // The first render waits for any split-off code the first window shows (setup
  // on first launch, open editors), so it looks exactly as it would unsplit.
  // A render error anywhere in the window ends up in a recoverable screen
  // instead of a blank window (parts of it have their own boundaries too).
  void preloadForFirstWindow().then(() => {
    playOpening();
    root.render(
      <React.StrictMode>
        <ErrorBoundary label="PzzaCode" variant="screen">
          <App />
        </ErrorBoundary>
        <ErrorBoundary label="Integration upkeep" variant="quiet">
          <IntegrationMaintenance />
        </ErrorBoundary>
      </React.StrictMode>,
    );
  });
}
