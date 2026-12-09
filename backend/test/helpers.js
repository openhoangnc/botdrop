import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Daemon } from "../server.js";

export const TOKEN = "123456";
export const AUTH = { Authorization: `Bearer ${TOKEN}` };

/** A canonical temp dir (macOS puts tmpdir behind a /var -> /private/var link). */
export function tempRoot(t, prefix = "bd-root-") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A root with a.txt, sub/b.txt and pic.png. */
export function fixtureRoot(t) {
  const root = tempRoot(t);
  write(path.join(root, "a.txt"), "hello");
  write(path.join(root, "sub", "b.txt"), "world");
  write(path.join(root, "pic.png"), "\x89PNG\r\n\x1a\n....");
  return root;
}

/** Start a Daemon on an ephemeral loopback port; closed when the test ends. */
export async function startDaemon(t, opts = {}) {
  const root = opts.root ?? fixtureRoot(t);
  const daemon = new Daemon({ root, token: TOKEN, id: "testid01", ...opts });
  const server = http.createServer(daemon.handle);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  daemon.port = server.address().port;
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${daemon.port}`;
  const get = (target, headers = AUTH, init = {}) => fetch(base + target, { headers, ...init });
  return { daemon, root, base, get };
}

/** A raw request, for headers fetch() refuses to set (Host). */
export function rawRequest(port, { path: target = "/hello", headers = {}, method = "GET" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: target, method, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}
