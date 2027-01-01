import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { checkPage, framable, pageAlive, webPageUrl } from "../lib/page-check.js";

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, url: new URL(`http://127.0.0.1:${server.address().port}/`) };
}

test("only web pages are asked", () => {
  for (const good of ["http://localhost:5173/", "http://127.0.0.1:3000/a?b=1", "http://[::1]:8080/", "https://example.com/a"]) assert.equal(webPageUrl(good)?.href, good);
  for (const bad of ["http://169.254.169.254/", "http://2852039166/", "http://[::ffff:169.254.169.254]/", "http://[fe80::1]/", "http://user:secret@localhost:3000/", "file:///etc/hosts", "localhost:3000", "", null, `http://localhost/${"a".repeat(2048)}`]) assert.equal(webPageUrl(bad), null, String(bad));
});

test("a redirect is followed to the page that would be shown", async (t) => {
  const { url } = await serve(t, (request, response) => {
    if (request.url === "/") { response.writeHead(302, { location: "/login", "x-frame-options": "DENY" }); response.end(); }
    else if (request.url === "/closed") { response.writeHead(301, { location: "/deny" }); response.end(); }
    else if (request.url === "/round") { response.writeHead(302, { location: "/round" }); response.end(); }
    else if (request.url === "/away") { response.writeHead(302, { location: "http://169.254.169.254/" }); response.end(); }
    else { if (request.url === "/deny") response.setHeader("x-frame-options", "DENY"); response.end("ok"); }
  });
  assert.deepEqual(await checkPage(url), { up: true, framable: true });
  assert.deepEqual(await checkPage(new URL("/closed", url)), { up: true, framable: false });
  assert.deepEqual(await checkPage(new URL("/round", url)), { up: true, framable: true }, "an endless one ends");
  assert.deepEqual(await checkPage(new URL("/away", url)), { up: true, framable: true }, "one to a refused address is not followed");
});

test("a page that forbids being framed says so", () => {
  assert.equal(framable({}), true);
  assert.equal(framable({ "x-frame-options": "SAMEORIGIN" }), false);
  assert.equal(framable({ "content-security-policy": "default-src 'self'; frame-ancestors 'self'" }), false);
  assert.equal(framable({ "content-security-policy": "default-src 'self'" }), true);
  // frame-ancestors wins over the older header.
  assert.equal(framable({ "content-security-policy": "frame-ancestors *", "x-frame-options": "DENY" }), true);
});

test("a server is up once it answers, and while it still builds the page", async (t) => {
  let hits = 0;
  const { server, url } = await serve(t, (request, response) => { hits++; if (request.url === "/") { response.setHeader("x-frame-options", "DENY"); response.end("ok"); } });
  assert.deepEqual(await checkPage(url), { up: true, framable: false });
  assert.deepEqual(await checkPage(new URL("/slow", url), { timeoutMs: 200 }), { up: true, framable: true });
  hits = 0;
  assert.deepEqual(await pageAlive(url), { up: true });
  assert.equal(hits, 0, "looking whether it still runs asks for no page");
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  assert.deepEqual(await checkPage(url), { up: false, framable: true });
  assert.deepEqual(await pageAlive(url), { up: false });
});
