// The addresses a tile can show beside its terminal: pages a session serves on
// this device, its forwarded ports, and sites on the web.

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Whether the tile's editor is open: its place beside the terminal can also hold a page. */
export const editorOpen = (code: { open: boolean; page?: string } | undefined): boolean => !!code?.open && code.page === undefined;

/** Names and numbers of a local network answer over http; macOS lets an app show the web over https only. */
const plainHost = (host: string): boolean => LOOPBACK.has(host) || !host.includes(".") || /^[\d.]+$/.test(host) || /\.(local|localhost)$/.test(host);

/** Whether the page is served on this device, where only its port says whose it is. */
export const onThisDevice = (page: string): boolean => LOOPBACK.has(new URL(page).hostname);

/** A saved or typed full address, normalized; null for anything a browser would not show as a page. */
export function webPage(text: unknown): string | null {
  if (typeof text !== "string" || text.length > 2048) return null;
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  if (url.protocol === "http:" && !plainHost(url.hostname)) url.protocol = "https:";
  return url.href;
}

/** What was typed in the address field: a port, a path of the shown page, or an address. */
export function pageAddress(input: string, current: string): string | null {
  const text = input.trim();
  if (!text) return null;
  if (text.startsWith("/")) {
    // A path stays on the shown page's site; "//name" would leave it.
    try { const url = new URL(text, current); return url.origin === new URL(current).origin ? webPage(url.href) : null; } catch { return null; }
  }
  if (/^\d+(?=$|[/?#])/.test(text)) return webPage(`http://localhost:${text}`);
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return webPage(text);
  const page = webPage(`http://${text}`);
  if (!page) return null;
  const { hostname, port } = new URL(page);
  // A single word is no address, unless it is this device or names a port.
  return hostname.includes(".") || LOOPBACK.has(hostname) || port ? page : null;
}

/** "localhost:5173/notes": the address without what goes without saying. */
export function shortAddress(page: string): string {
  const text = page.replace(/\/$/, ""), short = text.replace(/^https?:\/\//, "");
  return pageAddress(short, "") === page ? short : text;
}

export const pagePort = (page: string): number => Number(new URL(page).port || 80);
export const portPage = (port: number): string => `http://localhost:${port}/`;
