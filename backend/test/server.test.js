import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { VERSION, globToRegExp } from "../server.js";
import { AUTH, rawRequest, startDaemon, tempRoot, write } from "./helpers.js";

test("auth: only the right Bearer token gets in", async (t) => {
  const { get } = await startDaemon(t);
  const cases = [
    ["no header", {}, 401],
    ["wrong scheme", { Authorization: "Basic 123456" }, 401],
    ["wrong token", { Authorization: "Bearer 999999" }, 401],
    ["empty token", { Authorization: "Bearer " }, 401],
    ["canonical", AUTH, 200],
    ["hyphenated", { Authorization: "Bearer 123-456" }, 200],
    ["spaced", { Authorization: "Bearer 123 456" }, 200],
    ["lower-case scheme", { Authorization: "bearer 123456" }, 200],
  ];
  for (const [name, headers, want] of cases) {
    assert.equal((await get("/auth", headers)).status, want, name);
  }
});

test("wrong tokens are throttled, the right one never is", async (t) => {
  const { get } = await startDaemon(t);
  const bad = { Authorization: "Bearer 000000" };
  for (let i = 1; i <= 10; i++) assert.equal((await get("/auth", bad)).status, 401, `guess ${i}`);
  assert.equal((await get("/auth", bad)).status, 429, "over the limit");
  assert.equal((await get("/auth")).status, 200, "valid token during lockout");
});

test("requests without a token never trip the limiter", async (t) => {
  const { get } = await startDaemon(t);
  for (let i = 0; i < 30; i++) assert.equal((await get("/auth", {})).status, 401);
});

test("/hello is public and describes the daemon", async (t) => {
  const { get, root, daemon } = await startDaemon(t, { automation: true, idleMs: 60_000 });
  const res = await get("/hello", {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.app, "filebridge");
  assert.equal(body.version, VERSION);
  assert.equal(body.id, "testid01");
  assert.equal(body.port, daemon.port);
  assert.equal(body.pid, process.pid);
  assert.equal(body.root, root);
  assert.equal(body.automation, true);
  assert.equal(body.idleSeconds, 60);
});

test("automation is off unless asked for", async (t) => {
  const { get } = await startDaemon(t);
  assert.equal((await (await get("/hello", {})).json()).automation, false);
});

test("Host must be the daemon's own loopback address (DNS rebinding)", async (t) => {
  const { daemon } = await startDaemon(t);
  const port = daemon.port;
  assert.equal((await rawRequest(port, { headers: { Host: `127.0.0.1:${port}` } })).status, 200);
  assert.equal((await rawRequest(port, { headers: { Host: `localhost:${port}` } })).status, 200);
  assert.equal((await rawRequest(port, { headers: { Host: `evil.example:${port}` } })).status, 403);
  assert.equal((await rawRequest(port, { headers: { Host: `127.0.0.1:${port + 1}` } })).status, 403);
});

test("web page origins are refused, the extension's is not", async (t) => {
  const { get } = await startDaemon(t);
  assert.equal((await get("/hello", { Origin: "https://evil.example" })).status, 403);
  assert.equal((await get("/hello", { Origin: "null" })).status, 403);
  assert.equal((await get("/auth", { ...AUTH, Origin: "https://evil.example" })).status, 403);
  assert.equal((await get("/auth", { ...AUTH, Origin: "chrome-extension://abcdefghijklmnop" })).status, 200);
});

test("/stat reports existence without being an oracle outside root", async (t) => {
  const { get, root } = await startDaemon(t);
  const stat = async (p) => {
    const res = await get(`/stat?path=${encodeURIComponent(p)}`);
    return { status: res.status, body: res.status === 200 ? await res.json() : null };
  };

  let r = await stat(path.join(root, "a.txt"));
  assert.equal(r.status, 200);
  assert.deepEqual(
    { exists: r.body.exists, isDir: r.body.isDir, size: r.body.size, name: r.body.name, path: r.body.path, type: r.body.type },
    { exists: true, isDir: false, size: 5, name: "a.txt", path: path.join(root, "a.txt"), type: "text/plain" },
  );
  r = await stat("sub/b.txt");
  assert.equal(r.body.exists, true);
  r = await stat("sub");
  assert.equal(r.body.exists && r.body.isDir, true);
  r = await stat("nope.txt");
  assert.deepEqual(r.body, { exists: false });

  assert.equal((await stat("../")).status, 403);
  assert.equal((await stat("/etc/passwd")).status, 403);
  assert.equal((await stat("/no/such/place")).status, 403);
  assert.equal((await stat("a\0.txt")).status, 400);
});

test("/file streams bytes with type, length and name", async (t) => {
  const { get, root } = await startDaemon(t);
  let res = await get(`/file?path=${encodeURIComponent(path.join(root, "a.txt"))}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), "5");
  assert.equal(res.headers.get("x-filebridge-name"), "a.txt");
  assert.equal(await res.text(), "hello");

  res = await get("/file?path=pic.png");
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("x-filebridge-type"), "image/png");
  await res.arrayBuffer();

  res = await get("/file?path=sub/b.txt");
  assert.equal(await res.text(), "world");
});

test("/file gives an unknown extension an empty type, like a native picker", async (t) => {
  const root = tempRoot(t);
  write(path.join(root, "data.weird"), "?");
  const { get } = await startDaemon(t, { root });
  const res = await get("/file?path=data.weird");
  assert.equal(res.headers.get("content-type"), "application/octet-stream");
  assert.equal(res.headers.get("x-filebridge-type"), "");
  await res.arrayBuffer();
});

test("/file expands ~ to the home directory", async (t) => {
  const home = tempRoot(t, "fb-home-");
  write(path.join(home, "Desktop", "shot.png"), "png");
  const { get } = await startDaemon(t, { root: home, home });
  const res = await get(`/file?path=${encodeURIComponent("~/Desktop/shot.png")}`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "png");
});

test("/file streams a large file intact", async (t) => {
  const root = tempRoot(t);
  const data = randomBytes(24 * 1024 * 1024 + 17);
  write(path.join(root, "big.bin"), data);
  const { get } = await startDaemon(t, { root });
  const res = await get("/file?path=big.bin");
  assert.equal(res.headers.get("content-length"), String(data.length));
  const got = Buffer.from(await res.arrayBuffer());
  const sha = (b) => createHash("sha256").update(b).digest("hex");
  assert.equal(sha(got), sha(data));
});

test("/file refuses what it must", async (t) => {
  const { get } = await startDaemon(t);
  const cases = [
    ["../../etc/passwd", 403],
    ["/etc/passwd", 403],
    ["a%00.txt", 400],
    ["nope.txt", 404],
    ["sub", 400],
  ];
  for (const [p, want] of cases) {
    const res = await get(`/file?path=${p}`);
    assert.equal(res.status, want, p);
    await res.arrayBuffer();
  }
});

test("/list: one level, sorted, with sizes and globs", async (t) => {
  const { get } = await startDaemon(t);
  const list = async (q) => {
    const res = await get(`/list${q}`);
    assert.equal(res.status, 200, q);
    return res.json();
  };

  const all = await list("");
  assert.deepEqual(
    all.entries.map((e) => e.name),
    ["a.txt", "pic.png", "sub"],
  );
  const byName = Object.fromEntries(all.entries.map((e) => [e.name, e]));
  assert.deepEqual(byName["a.txt"], { name: "a.txt", isDir: false, size: 5 });
  assert.deepEqual(byName.sub, { name: "sub", isDir: true });
  assert.equal(all.truncated, false);

  assert.deepEqual((await list("?path=sub")).entries.map((e) => e.name), ["b.txt"]);
  assert.deepEqual((await list("?glob=*.png")).entries.map((e) => e.name), ["pic.png"]);
  assert.deepEqual((await list("?glob=*.nope")).entries, []);
});

test("/list refuses what it must", async (t) => {
  const { get } = await startDaemon(t);
  const cases = [
    ["/list?path=a.txt", 400],
    ["/list?path=nope", 404],
    ["/list?path=../..", 403],
    ["/list?path=/etc", 403],
    ["/list?glob=%5B", 400],
    ["/list?path=a%00b", 400],
  ];
  for (const [target, want] of cases) assert.equal((await get(target)).status, want, target);
  assert.equal((await get("/list", {})).status, 401, "no token");
  assert.equal((await get("/list", AUTH, { method: "POST" })).status, 405);
});

test("/list follows a symlink only when it stays inside root", async (t) => {
  const root = tempRoot(t);
  const outside = tempRoot(t, "fb-outside-");
  write(path.join(root, "real.txt"), "12345");
  write(path.join(outside, "secret.txt"), "TOP SECRET!!");
  fs.symlinkSync(path.join(root, "real.txt"), path.join(root, "inside-link"));
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "outside-link"));
  const { get } = await startDaemon(t, { root });
  const { entries } = await (await get("/list")).json();
  const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
  assert.deepEqual(byName["inside-link"], { name: "inside-link", isDir: false, size: 5 });
  assert.deepEqual(byName["outside-link"], { name: "outside-link", isDir: false });
});

test("POST /shutdown needs the token and answers before stopping", async (t) => {
  let reason = null;
  const { get } = await startDaemon(t, { onShutdown: (r) => (reason = r) });
  assert.equal((await get("/shutdown")).status, 405, "GET");
  assert.equal((await get("/shutdown", {}, { method: "POST" })).status, 401, "no token");
  assert.equal(reason, null);
  const res = await get("/shutdown", AUTH, { method: "POST" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, stopping: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reason, "stopped from the extension");
});

test("only file requests count as activity", async (t) => {
  const { get, daemon } = await startDaemon(t, { idleMs: 60_000 });
  daemon.lastActivity = 1;
  await (await get("/hello", {})).arrayBuffer();
  await (await get("/auth")).arrayBuffer();
  assert.equal(daemon.lastActivity, 1, "/hello and /auth must not keep a daemon alive");
  assert.equal(daemon.isIdle(), true);
  await (await get("/stat?path=a.txt")).arrayBuffer();
  assert.ok(daemon.lastActivity > 1, "/stat counts");
  assert.equal(daemon.isIdle(), false);
});

test("a download in progress is never idle", async (t) => {
  const { daemon } = await startDaemon(t, { idleMs: 1000 });
  daemon.lastActivity = 1;
  daemon.inflight = 1;
  assert.equal(daemon.isIdle(), false);
  daemon.inflight = 0;
  assert.equal(daemon.isIdle(), true);
});

test("unknown endpoints are 404", async (t) => {
  const { get } = await startDaemon(t);
  assert.equal((await get("/nope")).status, 404);
  assert.equal((await get("/__proto__")).status, 404);
});

test("globToRegExp", () => {
  const cases = [
    ["*.png", "a.png", true],
    ["*.png", "a.jpg", false],
    ["shot-?.png", "shot-1.png", true],
    ["shot-?.png", "shot-10.png", false],
    ["[ab]*", "apple", true],
    ["[ab]*", "cherry", false],
    ["[!ab]*", "cherry", true],
    ["[a-c].txt", "b.txt", true],
    ["a.b", "axb", false],
    ["\\*", "*", true],
    ["(x)+", "(x)+", true],
  ];
  for (const [glob, name, want] of cases) assert.equal(globToRegExp(glob).test(name), want, `${glob} ~ ${name}`);
  assert.throws(() => globToRegExp("["));
});
