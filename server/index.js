// PzzaCode backend. Runs in one of two roles:
//
//   source   (default, on the devbox): tmux/ports are local; it cannot forward.
//   receiver (PZZA_SERVER_HOST set, on the Mac): tmux/ports come from the devbox
//            over ssh, and it OWNS port forwarding (ssh -L), so the UI exposes a
//            global enable/disable - the "receiver controls" only show here.
//
// The frontend asks /capabilities and shows forwarding controls only when the
// connected backend can actually forward. This file is the composition root: it
// wires the HTTP routes to the focused modules in ./lib and boots the server.
import http from "node:http";
import { createServerShutdown, watchDesktopLifetime } from "./lib/agent-lifecycle.js";
import { quickChatRouter } from "./lib/quick-chat.js";
import { createDeviceSession } from "./lib/session-create.js";
import { handoffSession, sourceConversation } from "./lib/session-handoff.js";
import { parseConversationQuery } from "./lib/agent-conversations.js";
import { readSessionLayout, restoreSessions } from "./lib/session-restore.js";

import { DEVBOX, IS_CLIENT, MCP_PATH, PORT } from "./lib/config.js";
import { SSH_TOKEN, shOn, shQuote } from "./lib/shell.js";
import { tmuxCommand } from "./lib/tmux-client.js";
import {
  AGENT_ID,
  cors,
  hostOk,
  isJsonObject,
  json,
  ndjson,
  readBody,
  publishAgentToken,
  requestToken,
  tokenOk,
} from "./lib/http.js";
import { checkPage, pageAlive, webPageUrl } from "./lib/page-check.js";
import { listPorts, listPortDetails, terminateListener, stopPortContainer } from "./lib/ports.js";
import { listSessions, listWindows, scanSessions, sessionActivity, paneOutputActivity, terminateSession, duplicateSession, renameSession, listPreviousNames, WINDOW_ID } from "./lib/tmux.js";
import { normalizeSessionName } from "./lib/session-name.js";
import { forwardStatus, setForwardEnabled, startForwardLoop } from "./lib/forward.js";
import { listAccounts } from "./lib/accounts.js";
import { USAGE_FRESH_MS, collectUsage, fixClaudeToken } from "./lib/usage.js";
import { createRemoteSpend, createRemoteUsage, remoteAccounts } from "./lib/device-agent.js";
import { createMcpRepair } from "./lib/mcp-repair.js";
import { gitProtectorRouter, repairGitProtectionInstalls } from "./lib/git-protector.js";
import { gitStatusRouter } from "./lib/git-status.js";
import { gitReviewRouter } from "./lib/git-review.js";
import { gitLinesRouter } from "./lib/git-lines.js";
import { checkpointsRouter } from "./lib/checkpoints.js";
import { worktreeSetupRouter } from "./lib/worktree-setup.js";
import { worktreeLandRouter } from "./lib/worktree-land.js";
import { tasksRouter } from "./lib/tasks.js";
import { createBotHomes } from "./lib/bot-homes.js";
import { createBots } from "./lib/bots.js";
import { createTelegram } from "./lib/telegram.js";
import { SPEND_FRESH_MS, computeSpend } from "./lib/spend.js";
import { sessionCostRouter } from "./lib/session-cost.js";
import { sessionAgentCostsRouter } from "./lib/session-agent-costs.js";
import { sessionStepsRouter } from "./lib/session-steps.js";
import { agentSessionsRouter } from "./lib/agent-sessions.js";
import { deviceInfo } from "./lib/device-info.js";
import { deviceStatsRouter } from "./lib/device-stats.js";
import { deviceProcessesRouter } from "./lib/device-processes.js";
import { deviceDockerRouter } from "./lib/device-docker.js";
import { deviceReconnectRouter } from "./lib/device-remote.js";
import { deviceOs, doctor, sshHosts } from "./lib/system.js";
import { DeviceAddressError, deviceAddress } from "./lib/device-address.js";
import { mcpConfigs, mcpInstall } from "./lib/mcp.js";
import { currentSession } from "./lib/current-session.js";
import { createAppControl, createAppControlRouter } from "./lib/app-control.js";
import { createRemoteAppControlRouter } from "./lib/app-control-remote.js";
import { installAgent } from "./lib/install.js";
import { deviceVersionRouter } from "./lib/device-version.js";
import { filesRouter } from "./lib/files.js";
import { desktopMessage } from "./lib/paths.js";
import { codeSearchRouter } from "./lib/code-search.js";
import { startPtyBridge, sweepOrphanViews } from "./lib/pty.js";
import { PaneModeRequestError, paneHistory, paneLines, paneLinesRequest, paneMode, paneModeRequest, paneScroll, paneScrollRequest, paneTarget } from "./lib/pane-mode.js";
import { scanProjects, syncProjects, cancelProjectSync, createProjectsRoot } from "./lib/projects.js";

// A query-param host, validated for safe ssh use ("" when absent/invalid).
const queryHost = (url) => {
  const h = url.searchParams.get("host") || "";
  return SSH_TOKEN.test(h) ? h : "";
};

const remoteUsage = createRemoteUsage();
const remoteSpend = createRemoteSpend();
// When this device's own usage and spend were last read (the app polls usage
// every few minutes while visible; spend only while its panel opens). The
// background warm-ups below keep running for an hour after the last read and
// then pause, so an unwatched agent stops scanning transcripts and calling the
// provider endpoints. Boot counts as a read: the first panel open is instant.
const WARM_WHILE_READ_MS = 60 * 60 * 1000;
let usageReadAt = Date.now();
let spendReadAt = Date.now();
const repairMcp = createMcpRepair();
const bots = createBots({ onNews: (news) => telegram.news(news), onGone: (bot) => void telegram.disconnect({ bot }).catch(() => {}) });
const telegram = createTelegram({ bots });
// Some bots live on another device, whose own agent runs them.
const botHomes = createBotHomes({ bots, telegram });
const appControl = createAppControl();
const appControlRouter = createAppControlRouter(appControl, json);
// An app window here registering with another device's agent, so an MCP
// server on that device can control it (relayed over SSH).
const remoteAppControlRouter = createRemoteAppControlRouter(undefined, json);
// A rejected request handler must answer that request, never escape as an
// unhandled rejection that would end the agent and every attached terminal.
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(() => {
    if (res.headersSent) res.destroy();
    else json(res, 500, { error: "The device agent could not complete this request" });
  });
});

// Every route that reads a JSON body requires an object: `null`, arrays and
// primitives are valid JSON but never a valid request.
const invalidBody = (res) => json(res, 400, { error: "invalid request" });

async function handleRequest(req, res) {
  if (shutdown.stopping) {
    res.setHeader("Connection", "close");
    return json(res, 503, { error: "Device agent is shutting down" });
  }
  // Defeat DNS rebinding: only a loopback Host on our port is served at all.
  if (!hostOk(req)) {
    res.writeHead(421, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "bad host" }));
  }
  if (req.method === "OPTIONS") {
    cors(res);
    res.writeHead(204);
    return res.end();
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
  // Everything except the liveness probe needs the per-launch token.
  if (url.pathname !== "/health" && !tokenOk(requestToken(req, url))) {
    return json(res, 401, { error: "unauthorized" });
  }
  if (await remoteAppControlRouter(req, res, url)) return;
  if (await appControlRouter(req, res, url)) return;
  if (await gitProtectorRouter(req, res, url, json)) return;
  if (await gitStatusRouter(req, res, url, json)) return;
  if (await gitReviewRouter(req, res, url, json)) return;
  if (await gitLinesRouter(req, res, url, json)) return;
  if (await checkpointsRouter(req, res, url, json)) return;
  if (await worktreeSetupRouter(req, res, url, json)) return;
  if (await worktreeLandRouter(req, res, url, json)) return;
  if (await tasksRouter(req, res, url, json)) return;
  if (await botHomes.router(req, res, url, json)) return;
  if (await sessionCostRouter(req, res, url, json)) return;
  // Every agent of one tmux session: usage, context, and compacting one.
  if (await sessionAgentCostsRouter(req, res, url, json)) return;
  if (await sessionStepsRouter(req, res, url, json)) return;
  // One past conversation as turns, for a handoff (agent-conversations.js).
  if (url.pathname === "/agent-sessions/conversation" && req.method === "GET") {
    const host = url.searchParams.get("host") || "";
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "Invalid device host" });
    let query;
    try { query = parseConversationQuery(url.searchParams); } catch (error) { return json(res, 400, { error: error.message }); }
    try { return json(res, 200, await sourceConversation(host, query)); }
    catch { return json(res, 503, { error: host ? "Conversations are unavailable on that device" : "Conversations are unavailable on this device" }); }
  }
  // Past agent conversations, of this device or (with ?host=) another one.
  if (await agentSessionsRouter(req, res, url, json)) return;
  if (await quickChatRouter(req, res, url, json)) return;
  // Devices hub: live stats, processes and Docker of this device or another one over SSH.
  if (await deviceStatsRouter(req, res, url, json)) return;
  if (await deviceProcessesRouter(req, res, url, json)) return;
  if (await deviceDockerRouter(req, res, url, json)) return;
  if (await deviceReconnectRouter(req, res, url, json)) return;
  if (await deviceVersionRouter(req, res, url, json)) return;

  if (url.pathname === "/capabilities") {
    return json(res, 200, { role: IS_CLIENT ? "client" : "source", forward: IS_CLIENT, host: DEVBOX || null });
  }
  if (url.pathname === "/doctor") return json(res, 200, await doctor());
  if (url.pathname === "/usage") {
    const host = url.searchParams.get("host") || "";
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "Invalid device host" });
    if (!host) usageReadAt = Date.now();
    try { return json(res, 200, host ? await remoteUsage(host, url.searchParams.get("fresh") === "1") : await collectUsage({ fresh: url.searchParams.get("fresh") === "1" })); }
    catch { return json(res, 503, { error: "Usage is unavailable on this device" }); }
  }
  if (url.pathname === "/usage/fix" && req.method === "POST") {
    const body = await readBody(req);
    if (!body || body.provider !== "claude" || typeof body.label !== "string") return json(res, 400, { error: "Automatic fix is only available for Claude accounts." });
    const fixed = await fixClaudeToken(body.label);
    if (!fixed.ok) return json(res, 503, { error: fixed.error });
    return json(res, 200, { fixed: true });
  }
  if (url.pathname === "/accounts") {
    const host = url.searchParams.get("host") || "";
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "Invalid device host" });
    if (!host) return json(res, 200, listAccounts());
    try { return json(res, 200, await remoteAccounts(host)); }
    catch { return json(res, 503, { error: "Accounts are unavailable on that device" }); }
  }
  if (url.pathname === "/spend") {
    const host = url.searchParams.get("host") || "";
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "Invalid device host" });
    if (!host) spendReadAt = Date.now();
    try { return json(res, 200, host ? await remoteSpend(host, url.searchParams.get("fresh") === "1") : await computeSpend({ fresh: url.searchParams.get("fresh") === "1" })); }
    catch { return json(res, 503, { error: "Spend is unavailable on this device" }); }
  }

  // File access (local + ssh-proxied): /fs/list, /file/read|raw|write, /paste-image.
  if (await filesRouter(req, res, url)) return;
  // Project file listing and text search for the editor: /code/files, /code/search.
  if (await codeSearchRouter(req, res, url, json)) return;

  if (url.pathname === "/agent/install" && req.method === "POST") {
    const body = await readBody(req);
    if (!isJsonObject(body)) return invalidBody(res);
    return installAgent(body, res);
  }
  if (url.pathname === "/sessions") return json(res, 200, await listSessions());
  if (url.pathname === "/session/current") {
    const pid = Number(url.searchParams.get("pid"));
    if (!Number.isInteger(pid) || pid < 2) return json(res, 400, { error: "Invalid process ID" });
    return json(res, 200, await currentSession(pid));
  }
  // Live current directory of a session's active pane, so the code editor can
  // root at wherever the terminal actually is right now (a fresh session, or one
  // that has cd'd since the last scan).
  if (url.pathname === "/session/path") {
    const name = String(url.searchParams.get("name") || "").trim();
    if (!name) return json(res, 400, { error: "name required" });
    const win = url.searchParams.get("window");
    let target;
    try { target = paneTarget(name, win ? Number(win) : undefined); }
    catch (error) { return json(res, 400, { error: error instanceof PaneModeRequestError ? error.message : "Invalid request" }); }
    const cmd = `${tmuxCommand(queryHost(url) || undefined)} display-message -p -t ${shQuote(target)} '#{pane_current_path}'`;
    const out = await new Promise((resolve) =>
      shOn(queryHost(url), cmd, (err, o) => resolve(err ? "" : String(o || "").trim())),
    );
    return json(res, 200, { path: out });
  }
  // Whether a tile's pane is in a tmux mode (copy-mode after a wheel-up), or
  // leave that mode so the tile's typed input reaches the program again.
  if (url.pathname === "/session/pane-mode" && req.method === "POST") {
    let request;
    try { request = paneModeRequest(await readBody(req)); }
    catch (error) { return json(res, 400, { error: error instanceof PaneModeRequestError ? error.message : "Invalid request" }); }
    try { return json(res, 200, await paneMode(request)); }
    catch (error) { return json(res, 503, { error: error.message }); }
  }
  // A tile's pane history and visible rows in one capture: an approval prompt
  // whose input starts above the screen is read in full from it.
  if (url.pathname === "/session/pane-lines" && req.method === "POST") {
    let request;
    try { request = paneLinesRequest(await readBody(req)); }
    catch (error) { return json(res, 400, { error: error instanceof PaneModeRequestError ? error.message : "Invalid request" }); }
    try { return json(res, 200, await paneLines(request)); }
    catch (error) { return json(res, 503, { error: error.message }); }
  }
  // A tile's whole history for the searches over it.
  if (url.pathname === "/session/pane-history" && req.method === "POST") {
    let request;
    try { request = paneLinesRequest(await readBody(req)); }
    catch (error) { return json(res, 400, { error: error instanceof PaneModeRequestError ? error.message : "Invalid request" }); }
    try { return json(res, 200, await paneHistory(request)); }
    catch (error) { return json(res, 503, { error: error.message }); }
  }
  // A tile's pane scroll for the session scrollbar: read it, or with `to`
  // scroll copy-mode to that many rows above the bottom first.
  if (url.pathname === "/session/pane-scroll" && req.method === "POST") {
    let request;
    try { request = paneScrollRequest(await readBody(req)); }
    catch (error) { return json(res, 400, { error: error instanceof PaneModeRequestError ? error.message : "Invalid request" }); }
    try { return json(res, 200, await paneScroll(request)); }
    catch (error) { return json(res, 503, { error: error.message }); }
  }
  if (url.pathname === "/scan") {
    const host = url.searchParams.has("host") ? url.searchParams.get("host") : undefined;
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "invalid host" });
    try { return json(res, 200, await scanSessions(host)); }
    catch { return json(res, 503, { error: "Could not scan sessions on this device" }); }
  }
  if (url.pathname === "/sessions/previous-names" && req.method === "GET") {
    const host = url.searchParams.has("host") ? url.searchParams.get("host") : undefined;
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "invalid host" });
    try { return json(res, 200, await listPreviousNames(host)); }
    catch { return json(res, 503, { error: "Could not list the sessions on this device" }); }
  }
  if (url.pathname === "/sessions/activity" && req.method === "GET") {
    const host = url.searchParams.has("host") ? url.searchParams.get("host") : undefined;
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "invalid host" });
    try { return json(res, 200, await sessionActivity(host)); }
    catch { return json(res, 503, { error: "Could not read session activity on this device" }); }
  }
  // Last-output epoch per tmux pane, so hidden tiles can show a live dot
  // without streaming any pty output.
  if (url.pathname === "/sessions/output-activity" && req.method === "GET") {
    const host = url.searchParams.has("host") ? url.searchParams.get("host") : undefined;
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "invalid host" });
    try { return json(res, 200, await paneOutputActivity(host)); }
    catch { return json(res, 503, { error: "Could not read output activity on this device" }); }
  }
  if (url.pathname === "/device/info" && req.method === "GET") {
    const host = url.searchParams.get("host") || "";
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "invalid host" });
    return json(res, 200, await deviceInfo(host, { fresh: url.searchParams.get("fresh") === "1" }));
  }
  if (url.pathname === "/device/os" && req.method === "GET") {
    const host = url.searchParams.get("host") || "";
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "invalid host" });
    return json(res, 200, await deviceOs(host));
  }
  if (url.pathname === "/ssh/hosts") return json(res, 200, sshHosts());
  // Where a device's SSH target goes now, finding it again after its LAN
  // address changed, and pointing it at the new address (device-address.js).
  if (url.pathname.startsWith("/device/address")) {
    const failed = (error) => json(res, error instanceof DeviceAddressError ? error.status : 503,
      { error: error instanceof DeviceAddressError ? error.message : "Could not update the device address" });
    try {
      if (url.pathname === "/device/address" && req.method === "GET") return json(res, 200, await deviceAddress.describe(url.searchParams.get("host") ?? ""));
      if (req.method === "POST" && (url.pathname === "/device/address/locate" || url.pathname === "/device/address/apply")) {
        const body = await readBody(req);
        if (!isJsonObject(body)) return json(res, 400, { error: "invalid request" });
        if (url.pathname === "/device/address/locate") return json(res, 200, await deviceAddress.locate(body.host));
        return json(res, 200, await deviceAddress.apply(body.host, body.address));
      }
    } catch (error) { return failed(error); }
  }
  if (url.pathname === "/windows") {
    const host = url.searchParams.has("host") ? url.searchParams.get("host") : undefined;
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "invalid host" });
    try { return json(res, 200, await listWindows(host)); }
    catch (error) { return json(res, 503, { error: error.message }); }
  }
  if (url.pathname === "/ports/details") {
    const host = url.searchParams.has("host") ? url.searchParams.get("host") : undefined;
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "invalid host" });
    try { return json(res, 200, await listPortDetails(host)); }
    catch (error) { return json(res, 503, { error: error.message }); }
  }
  if (url.pathname === "/ports/page") {
    const page = webPageUrl(url.searchParams.get("url"));
    if (!page) return json(res, 400, { error: "Only web pages are looked at." });
    return json(res, 200, url.searchParams.get("load") === "1" ? await checkPage(page) : await pageAlive(page));
  }
  if (url.pathname === "/ports") {
    try { return json(res, 200, await listPorts()); }
    catch (error) { return json(res, 503, { error: error.message }); }
  }
  if (url.pathname === "/ports/kill" && req.method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "invalid request" });
    if (body.host !== undefined && (typeof body.host !== "string" || (body.host && !SSH_TOKEN.test(body.host)))) {
      return json(res, 400, { error: "invalid host" });
    }
    if (!Number.isInteger(body.pid)) return json(res, 400, { error: "Enter a valid process ID." });
    try { return json(res, 200, await terminateListener({ host: body.host ?? "", pid: body.pid })); }
    catch (error) { return json(res, error.message?.startsWith("Enter a valid") || error.message?.startsWith("Invalid") ? 400 : 503, { error: error.message }); }
  }
  if (url.pathname === "/ports/stop-container" && req.method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "invalid request" });
    if (body.host !== undefined && (typeof body.host !== "string" || (body.host && !SSH_TOKEN.test(body.host)))) {
      return json(res, 400, { error: "invalid host" });
    }
    if (typeof body.id !== "string" || (body.runtime !== "docker" && body.runtime !== "podman")) {
      return json(res, 400, { error: "Container ID or runtime is invalid." });
    }
    try { return json(res, 200, await stopPortContainer({ host: body.host ?? "", id: body.id, runtime: body.runtime })); }
    catch (error) { return json(res, error.message?.startsWith("Invalid") || error.message?.startsWith("Container ID") || error.message?.startsWith("Container runtime") ? 400 : 503, { error: error.message }); }
  }
  if (url.pathname === "/health") return json(res, 200, { ok: true, id: AGENT_ID });
  if (url.pathname === "/forward/status") return json(res, 200, forwardStatus());

  if (url.pathname === "/kill" && req.method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json(res, 400, { error: "invalid request" });
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return json(res, 400, { error: "session name is required" });
    if (body.host !== undefined && (typeof body.host !== "string" || (body.host && !SSH_TOKEN.test(body.host)))) {
      return json(res, 400, { error: "invalid host" });
    }
    const hasWin = body.window !== undefined && body.window !== null;
    if (hasWin && (!Number.isInteger(body.window) || body.window < 0)) return json(res, 400, { error: "invalid window" });
    // A window tile sends the stable window id it showed; the index alone can
    // point at a different window after renumbering or index reuse.
    const hasWindowId = body.windowId !== undefined && body.windowId !== null;
    if (hasWindowId && (typeof body.windowId !== "string" || !WINDOW_ID.test(body.windowId))) return json(res, 400, { error: "invalid window" });
    try {
      await terminateSession(name, hasWin ? body.window : undefined, body.host, hasWindowId ? body.windowId : undefined);
      json(res, 200, { ok: true });
    } catch (error) {
      if (error.status === 409) json(res, 409, { error: error.message });
      else json(res, 500, { error: "Could not close the session on this device" });
    }
    return;
  }
  if (url.pathname === "/sessions/duplicate" && req.method === "POST") {
    const body = await readBody(req);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        typeof body.name !== "string" || !body.name.trim() || /[\x00-\x1f\x7f]/.test(body.name) ||
        (body.window !== undefined && (!Number.isInteger(body.window) || body.window < 0)) ||
        (body.host !== undefined && (typeof body.host !== "string" || (body.host && !SSH_TOKEN.test(body.host))))) {
      return json(res, 400, { error: "Invalid source session, window, or device" });
    }
    try { return json(res, 200, await duplicateSession(body.name, body.window, body.host)); }
    catch { return json(res, 500, { error: "Could not duplicate the session on this device. Check that the source window is still running." }); }
  }
  if (url.pathname === "/sessions/rename" && req.method === "POST") {
    const body = await readBody(req);
    // The current name is checked loosely, like /kill: a session restored as
    // "<name> (restored)" must still be renamable. The new name follows the
    // same rules as a new session's name.
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        typeof body.name !== "string" || !body.name.trim() || /[\x00-\x1f\x7f]/.test(body.name) ||
        (body.window !== undefined && (!Number.isInteger(body.window) || body.window < 0)) ||
        (body.windowId !== undefined && (typeof body.windowId !== "string" || !WINDOW_ID.test(body.windowId) || body.window === undefined)) ||
        (body.host !== undefined && (typeof body.host !== "string" || (body.host && !SSH_TOKEN.test(body.host))))) {
      return json(res, 400, { error: "Invalid session, window, or device" });
    }
    let newName;
    try { newName = normalizeSessionName(body.newName); } catch (error) { return json(res, 400, { error: error.message }); }
    try {
      await renameSession(body.name, newName, body.window, body.host, body.windowId);
      if (body.window === undefined) botHomes.sessionRenamed(body.host, body.name, newName);
      return json(res, 200, { ok: true, name: newName });
    } catch (error) {
      return json(res, error.status === 409 ? 409 : 500, { error: error.status === 409 ? error.message : "Could not rename the session on this device" });
    }
  }
  if (url.pathname === "/forward/toggle" && req.method === "POST") {
    const body = await readBody(req);
    if (!isJsonObject(body)) return invalidBody(res);
    return json(res, 200, { enabled: setForwardEnabled(body.enabled) });
  }
  // Remote session restore after a device restarted (see session-restore.js).
  if (url.pathname === "/sessions/layout" && req.method === "GET") {
    const host = url.searchParams.get("host") ?? "";
    if (host && !SSH_TOKEN.test(host)) return json(res, 400, { error: "Invalid device host" });
    try { return json(res, 200, await readSessionLayout(host)); }
    catch (error) { return json(res, Number.isInteger(error.status) ? error.status : 503, { error: typeof error.status === "number" ? error.message : "Could not read the device's sessions" }); }
  }
  if (url.pathname === "/sessions/restore" && req.method === "POST") {
    const body = await readBody(req);
    if (!isJsonObject(body)) return invalidBody(res);
    try { return json(res, 200, await restoreSessions(body)); }
    catch (error) { return json(res, Number.isInteger(error.status) ? error.status : 500, { error: typeof error.status === "number" ? error.message : "Could not restore the sessions" }); }
  }
  // Handing a session to another device, account or agent: its checkout, its
  // conversation or a handoff brief; the app starts the new session and stops
  // the original.
  if (url.pathname === "/sessions/handoff" && req.method === "POST") {
    const body = await readBody(req);
    if (!isJsonObject(body)) return invalidBody(res);
    try { return json(res, 200, await handoffSession(body)); }
    catch (error) { return json(res, Number.isInteger(error.status) ? error.status : 500, { error: typeof error.status === "number" ? error.message : "Could not hand the session over" }); }
  }
  if (url.pathname === "/create" && req.method === "POST") {
    const body = await readBody(req);
    try { return json(res, 200, await createDeviceSession(body)); }
    catch (error) { return json(res, error.status ?? 503, { error: error.message }); }
  }

  // Project sync: git repos under the projects root, across every device.
  if (url.pathname === "/projects/scan" && req.method === "POST") {
    const body = await readBody(req);
    if (!isJsonObject(body)) return invalidBody(res);
    if (req.headers.accept === "application/x-ndjson") {
      const send = ndjson(res);
      try {
        const result = await scanProjects(body, {
          redact: true,
          onProgress: (progress) => send({ type: "progress", progress }),
        });
        send(result.error ? { type: "error", error: result.error } : { type: "result", result });
      } catch {
        send({ type: "error", error: "Project scan failed" });
      }
      return res.end();
    }
    const out = await scanProjects(body, { redact: true });
    return json(res, out.error ? 400 : 200, out);
  }
  if (url.pathname === "/projects/root" && req.method === "POST") {
    const body = await readBody(req);
    if (!isJsonObject(body)) return invalidBody(res);
    const out = await createProjectsRoot(body);
    return json(res, out.error ? 400 : 200, out);
  }
  if (url.pathname === "/projects/sync/cancel" && req.method === "POST") {
    const body = await readBody(req);
    if (!isJsonObject(body)) return invalidBody(res);
    const result = cancelProjectSync(body.operationId);
    return json(res, result.error ? 400 : 200, result);
  }
  if (url.pathname === "/projects/sync" && req.method === "POST") {
    const body = await readBody(req);
    if (!isJsonObject(body)) return invalidBody(res);
    const out = await syncProjects(body);
    return json(res, out.error ? 400 : 200, out);
  }
  if (url.pathname === "/mcp/repair" && req.method === "POST") {
    const body = await readBody(req);
    if (!isJsonObject(body) || (body.host !== undefined && (typeof body.host !== "string" || (body.host && !SSH_TOKEN.test(body.host))))) return json(res, 400, { error: "Invalid device host" });
    try { return json(res, 200, await repairMcp(body.host || "", body.fresh === true)); }
    catch (error) { return json(res, 503, { error: error.message }); }
  }
  if (url.pathname === "/mcp/config") return json(res, 200, { path: MCP_PATH, ...mcpConfigs(MCP_PATH) });
  if (url.pathname === "/mcp/install" && req.method === "POST") {
    const body = await readBody(req);
    if (!isJsonObject(body)) return invalidBody(res);
    return json(res, 200, await mcpInstall(String(body.framework || ""), MCP_PATH));
  }

  json(res, 404, { error: "not found" });
}

// Bots finish the step they are on before the process ends: a session they
// were starting is then on record, and the background service follows it.
let botsStopped = Promise.resolve();
const shutdown = createServerShutdown(server, () => void botsStopped.finally(() => process.exit(0)));
const stop = () => {
  if (!shutdown.stopping) botsStopped = botHomes.stop().then(() => Promise.all([bots.stop(), telegram.stop()]));
  shutdown.stop();
};

// If the port is already taken, a previous agent that has not yet noticed its
// own parent died may still hold it, so retry the bind for a few seconds to let
// that stale sibling self-exit. Past that window the occupant is not a
// self-releasing agent, so fail loudly - another process must not silently
// become "the agent" the app talks to (the app also verifies /health's id).
const BIND_DEADLINE = Date.now() + 8000;
server.on("error", (e) => {
  if (e && e.code === "EADDRINUSE" && Date.now() < BIND_DEADLINE) {
    setTimeout(() => server.listen(PORT, "127.0.0.1"), 500).unref();
    return;
  }
  console.error(`PzzaCode agent: cannot listen on 127.0.0.1:${PORT} (${e && e.code ? e.code : e})`);
  process.exit(2);
});
server.listen(PORT, "127.0.0.1", () => {
  try { publishAgentToken(); }
  catch {
    console.error("PzzaCode agent: cannot publish its local credential file");
    process.exit(2);
  }
  console.log(
    `PzzaCode agent on 127.0.0.1:${PORT} · role=${IS_CLIENT ? `client (ssh ${DEVBOX})` : "source"}`,
  );
  sweepOrphanViews();
  // Hooks written by an older release can point at a runtime that no longer
  // exists, which breaks every ref update in that repository, and a moved
  // repository silently loses its guard. Regenerate them, including in every
  // folder a terminal has open (the registry only knows a moved one's old path).
  setTimeout(() => {
    void listWindows()
      .then((windows) => repairGitProtectionInstalls([...new Set(windows.map((window) => window.path).filter(Boolean))]))
      .then((repaired) => {
        for (const { path, missingPrevious } of repaired) {
          console.log(`PzzaCode agent: repaired Git protection in ${path}`);
          if (missingPrevious) console.error(`PzzaCode agent: ${path} chains to missing Git hooks at ${missingPrevious}; its own hooks do not run`);
        }
      })
      .catch(() => undefined);
  }, 2000).unref();
  startPtyBridge(server);
  startForwardLoop();
  // Bots start what is due and follow what runs, for as long as this agent does.
  bots.start();
  void telegram.start().then(() => botHomes.start());
  // Warm the spend estimate in the background and keep it fresh, so the usage
  // panel gets it instantly instead of waiting on a multi-second transcript scan.
  const warmSpend = () => computeSpend().catch(() => undefined);
  setTimeout(warmSpend, 1500);
  setInterval(() => { if (Date.now() - spendReadAt < WARM_WHILE_READ_MS) void warmSpend(); }, SPEND_FRESH_MS);
  // Warm the account usage the same way: the provider round-trips happen in the
  // background so the first time the panel opens it is already populated.
  const warmUsage = () => collectUsage().catch(() => undefined);
  setTimeout(warmUsage, 800);
  setInterval(() => { if (Date.now() - usageReadAt < WARM_WHILE_READ_MS) void warmUsage(); }, USAGE_FRESH_MS);
});


for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, stop);
// The app's own stdin pipe also carries the files and folders the user opened
// in it from outside home, the only paths past the editor's home bound.
watchDesktopLifetime(stop, desktopMessage);
