// Whether a page can be shown beside a terminal: one a session serves on this
// device, or a site on the web. Says only that, never what the page holds.
import http from "node:http";
import https from "node:https";
import net from "node:net";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const TIMEOUT_MS = 2500;
const MAX_REDIRECTS = 5;
const isLocal = (url) => LOOPBACK.has(url.hostname);

/** The address as a URL, or null for anything but a web page. Link-local addresses, where clouds keep a machine's own secrets, are no pages. */
export function webPageUrl(text) {
  if (typeof text !== "string" || text.length > 2048) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  return /^(169\.254\.|\[fe[89ab]|\[::ffff:a9fe:)/.test(url.hostname) ? null : url;
}

// X-Frame-Options and frame-ancestors name who may show the page inside
// another one. The app is never its own origin, so only "anyone" lets it.
export function framable(headers) {
  const policies = [headers["content-security-policy"] ?? []].flat().join(",").split(/[,;]/).map((part) => part.trim().toLowerCase());
  const ancestors = policies.filter((part) => /^frame-ancestors(\s|$)/.test(part));
  if (ancestors.length) return ancestors.every((part) => part.split(/\s+/).includes("*"));
  return !headers["x-frame-options"];
}

/** Only whether something answers on the port: a page that is shown is not asked for again and again. */
export function pageAlive(url, { timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || (url.protocol === "https:" ? 443 : 80)) });
    const finish = (up) => { socket.destroy(); resolve({ up }); };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** Where a redirect leads, when it may be followed: a site on the web does not send the check to this device. */
function redirected(url, response) {
  if (response.statusCode < 300 || response.statusCode > 399 || !response.headers.location) return null;
  let next;
  try { next = webPageUrl(new URL(response.headers.location, url).href); } catch { return null; }
  return next && (isLocal(url) || !isLocal(next)) ? next : null;
}

/** Asks for the page, through its redirects, and reads no more than its headers. */
export function checkPage(url, { timeoutMs = TIMEOUT_MS, redirects = MAX_REDIRECTS } = {}) {
  return new Promise((resolve) => {
    let connected = false;
    const request = (url.protocol === "https:" ? https : http).get(url, { headers: { accept: "text/html,*/*" }, agent: false }, (response) => {
      const next = redirects > 0 ? redirected(url, response) : null;
      if (next) { response.destroy(); resolve(checkPage(next, { timeoutMs, redirects: redirects - 1 })); return; }
      const result = { up: true, framable: framable(response.headers) };
      response.destroy();
      resolve(result);
    });
    request.once("socket", (socket) => socket.once("connect", () => { connected = true; }));
    // Connected but silent: a server that builds the page first. It is shown once it is done.
    request.setTimeout(timeoutMs, () => { resolve({ up: connected, framable: true }); request.destroy(); });
    request.on("error", () => resolve({ up: false, framable: true }));
  });
}
