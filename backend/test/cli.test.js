// End-to-end tests of the real CLI: separate processes on real ports in the
// scanned range. They pick whatever ports are free, so they can run next to
// servers you already have open, and they only ever stop their own.

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { PORT_FIRST, PORT_LAST } from "../ports.js";
import { fixtureRoot } from "./helpers.js";

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));
const run = promisify(execFile);

/** Start `filebridge` with args; resolves once its banner names the port. */
function startServer(t, args) {
  const proc = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  proc.stdout.on("data", (c) => (out += c));
  proc.stderr.on("data", (c) => (out += c));
  const exited = new Promise((resolve) => proc.once("exit", (code) => resolve(code)));
  t.after(() => proc.kill("SIGKILL"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no banner after 5s:\n${out}`)), 5000);
    proc.stdout.on("data", () => {
      const port = /url\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(out)?.[1];
      const token = /token\s+([\d-]+)/.exec(out)?.[1];
      if (port && token) {
        clearTimeout(timer);
        resolve({ proc, port: Number(port), token, exited, output: () => out });
      }
    });
    exited.then((code) => reject(new Error(`exited with ${code} before listening:\n${out}`)));
  });
}

const hello = (port) => fetch(`http://127.0.0.1:${port}/hello`).then((r) => r.json());
const auth = (port, token) =>
  fetch(`http://127.0.0.1:${port}/auth`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.status);

test("many servers run side by side, each with its own folder and token", async (t) => {
  const a = await startServer(t, ["--root", fixtureRoot(t)]);
  const b = await startServer(t, ["--root", fixtureRoot(t), "--automation"]);
  assert.notEqual(a.port, b.port);
  for (const s of [a, b]) assert.ok(s.port >= PORT_FIRST && s.port <= PORT_LAST, `port ${s.port} in range`);

  assert.equal(await auth(a.port, a.token), 200);
  assert.equal(await auth(b.port, b.token), 200);
  if (a.token !== b.token) assert.equal(await auth(a.port, b.token), 401, "a token only opens its own server");

  const { stdout } = await run(process.execPath, [CLI, "list", "--json"]);
  const listed = JSON.parse(stdout);
  const mine = listed.filter((s) => s.port === a.port || s.port === b.port);
  assert.equal(mine.length, 2);
  assert.equal(mine.find((s) => s.port === b.port).automation, true);
});

test("a server stops itself after --idle without file activity", async (t) => {
  const s = await startServer(t, ["--root", fixtureRoot(t), "--idle", "1s"]);
  // Polling /hello is not activity, so it must not keep the server alive.
  const poll = setInterval(() => hello(s.port).catch(() => {}), 100);
  const code = await Promise.race([s.exited, new Promise((r) => setTimeout(() => r("timeout"), 5000))]);
  clearInterval(poll);
  assert.equal(code, 0, s.output());
  assert.match(s.output(), /stopping: no file activity for 1s/);
});

test("file activity keeps a server alive past --idle", async (t) => {
  const s = await startServer(t, ["--root", fixtureRoot(t), "--idle", "1s"]);
  const headers = { Authorization: `Bearer ${s.token}` };
  for (let i = 0; i < 6; i++) {
    await fetch(`http://127.0.0.1:${s.port}/stat?path=a.txt`, { headers }).then((r) => r.arrayBuffer());
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal((await hello(s.port)).app, "filebridge", "still running after 1.8s of activity");
});

test("--exit-with-parent stops the server when its parent exits", async (t) => {
  const root = fixtureRoot(t);
  // sh starts the server in the background, prints its pid and exits a second later.
  const script = `"${process.execPath}" "${CLI}" --root "${root}" --exit-with-parent & echo "pid=$!"; sleep 1`;
  const sh = spawn("sh", ["-c", script], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  sh.stdout.on("data", (c) => (out += c));
  await new Promise((r) => sh.once("exit", r));
  const pid = Number(/pid=(\d+)/.exec(out)?.[1]);
  assert.ok(pid > 0, out);
  t.after(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  });

  const deadline = Date.now() + 5000;
  let alive = true;
  while (alive && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, `server ${pid} outlived its parent:\n${out}`);
});

test("`filebridge stop PORT` stops that server only", async (t) => {
  const a = await startServer(t, ["--root", fixtureRoot(t)]);
  const b = await startServer(t, ["--root", fixtureRoot(t)]);
  const { stdout } = await run(process.execPath, [CLI, "stop", String(a.port)]);
  assert.match(stdout, new RegExp(`stopped :${a.port}`));
  assert.equal(await a.exited, 0);
  assert.equal((await hello(b.port)).app, "filebridge", "the other server is untouched");
});

test("usage errors exit with status 2", async () => {
  const fails = async (args, pattern) => {
    const err = await run(process.execPath, [CLI, ...args]).then(
      () => assert.fail(`${args.join(" ")} should fail`),
      (e) => e,
    );
    assert.equal(err.code, 2, args.join(" "));
    assert.match(err.stderr, pattern);
  };
  await fails([], /--root is required/);
  await fails(["--root", "/definitely/not/here"], /does not exist/);
  await fails(["--root", ".", "--token", "12ab"], /4-12 digits/);
  await fails(["--root", ".", "--idle", "soon"], /bad duration/);
  await fails(["--root", ".", "--bogus"], /Unknown option/);
  await fails(["stop"], /name the ports/);
});

test("--port outside the scanned range is refused", async () => {
  const err = await run(process.execPath, [CLI, "--root", path.dirname(CLI), "--port", "9999"]).catch((e) => e);
  assert.equal(err.code, 1);
  assert.match(err.stderr, /--port must be between/);
});
