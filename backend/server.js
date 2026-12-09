// The filebridge daemon's HTTP surface: one folder, one token, loopback only.
//
// Who may talk to it:
//   - The extension's service worker. Its fetches are authorised by the
//     extension's host permission for 127.0.0.1, so they need no CORS.
//   - The `filebridge` CLI (list/stop), which only uses the public /hello.
//
// Who may not:
//   - Web pages. Their requests carry an http(s) Origin and are refused before
//     anything else runs. There are no CORS headers, so a page could not read
//     a response anyway, and it cannot send the Authorization header without
//     a preflight that fails.
//   - DNS rebinding: a page whose host name re-resolves to 127.0.0.1 still
//     sends its own Host header, which must be 127.0.0.1:<port> or
//     localhost:<port>.
//
// Endpoints (all GET unless noted):
//   /hello             public: what is on this port (root, version, idle state)
//   /auth              token check, nothing else
//   /stat?path=        does a path exist; is it a file
//   /list?path=&glob=  one directory level, sorted by name
//   /file?path=        the bytes, streamed
//   POST /shutdown     stop this daemon
//
// /stat, /list and /file count as activity; the daemon stops itself after
// `idleMs` without any (see lifecycle.js). /hello and /auth do not count, so
// the extension's polling never keeps a daemon alive.

import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { humanSize } from "./format.js";
import { mimeType } from "./mime.js";
import { PathError, resolveWithin } from "./paths.js";
import { normalizeToken, tokensEqual } from "./tokens.js";

export const VERSION = "0.3.0";

const MAX_LIST_ENTRIES = 2000;
const WRONG_TOKENS_PER_MINUTE = 10;

export class Daemon {
  /**
   * @param {object} opts
   * @param {string} opts.root canonical folder to serve (fs.realpath applied)
   * @param {string} opts.token digits-only token
   * @param {string} opts.id random id of this daemon instance
   * @param {number} [opts.port] set once listening; the Host check needs it
   * @param {boolean} [opts.automation] advertise that pages may use window.filebridge
   * @param {number} [opts.idleMs] inactivity window before the daemon stops itself
   * @param {string} [opts.home] home directory for "~" (tests override it)
   * @param {(line: string) => void} [opts.log]
   * @param {(reason: string) => void} [opts.onShutdown] called after POST /shutdown is answered
   */
  constructor(opts) {
    this.root = opts.root;
    this.token = opts.token;
    this.id = opts.id;
    this.port = opts.port ?? 0;
    this.automation = Boolean(opts.automation);
    this.idleMs = opts.idleMs ?? 10 * 60_000;
    this.home = opts.home;
    this.log = opts.log ?? (() => {});
    this.onShutdown = opts.onShutdown ?? (() => {});
    this.startedAt = Date.now();
    this.lastActivity = Date.now();
    this.inflight = 0; // activity requests still running (a long download is not idle)
    this.limiter = new FailLimiter(WRONG_TOKENS_PER_MINUTE, 60_000);
    this.handle = this.handle.bind(this);
  }

  /** True once nothing has happened for idleMs and no transfer is running. */
  isIdle(now = Date.now()) {
    return this.inflight === 0 && now - this.lastActivity >= this.idleMs;
  }

  idleRemainingMs(now = Date.now()) {
    if (this.inflight > 0) return this.idleMs;
    return Math.max(0, this.idleMs - (now - this.lastActivity));
  }

  /** The public description served by /hello. Nothing here is secret. */
  hello() {
    return {
      app: "filebridge",
      version: VERSION,
      id: this.id,
      port: this.port,
      pid: process.pid,
      root: this.root,
      automation: this.automation,
      idleSeconds: Math.round(this.idleMs / 1000),
      idleRemaining: Math.round(this.idleRemainingMs() / 1000),
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
    };
  }

  resolve(input) {
    return resolveWithin(this.root, input, { home: this.home });
  }

  /** The node:http request listener. */
  async handle(req, res) {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      const host = String(req.headers.host ?? "").toLowerCase();
      if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
        return sendError(res, 403, "unexpected Host header");
      }
      const origin = req.headers.origin;
      if (origin !== undefined && !origin.startsWith("chrome-extension://")) {
        return sendError(res, 403, "web pages cannot use filebridge");
      }

      const route = ROUTES.get(url.pathname);
      if (!route) return sendError(res, 404, "no such endpoint");
      if (req.method !== route.method) {
        return sendError(res, 405, "method not allowed", { Allow: route.method });
      }
      if (route.auth) {
        const auth = this.checkAuth(req);
        if (auth === "limited") return sendError(res, 429, "too many wrong tokens, wait a minute");
        if (auth !== "ok") {
          return sendError(res, 401, "wrong or missing token", { "WWW-Authenticate": 'Bearer realm="filebridge"' });
        }
      }
      if (route.activity) this.trackActivity(res);
      await route.run(this, req, res, url.searchParams);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
      } else if (err instanceof PathError) {
        sendError(res, { invalid: 400, outside: 403, missing: 404 }[err.code], err.message);
      } else {
        this.log(`error: ${err?.message ?? err}`);
        sendError(res, 500, "internal error");
      }
    }
  }

  /** @returns {"ok" | "missing" | "wrong" | "limited"} */
  checkAuth(req) {
    const match = /^Bearer\s+(.*)$/i.exec(req.headers.authorization ?? "");
    const given = match ? normalizeToken(match[1]) : "";
    // A request without a token is a probe, not a guess: it never counts.
    if (!given) return "missing";
    if (tokensEqual(given, this.token)) {
      this.limiter.reset();
      return "ok";
    }
    return this.limiter.fail() ? "limited" : "wrong";
  }

  trackActivity(res) {
    this.inflight++;
    this.lastActivity = Date.now();
    res.once("close", () => {
      this.inflight--;
      this.lastActivity = Date.now();
    });
  }
}

// ---------------------------------------------------------------------------
// Routes

const ROUTES = new Map([
  ["/hello", { method: "GET", auth: false, activity: false, run: (d, req, res) => sendJSON(res, 200, d.hello()) }],
  ["/auth", { method: "GET", auth: true, activity: false, run: (d, req, res) => sendJSON(res, 200, { ok: true }) }],
  ["/stat", { method: "GET", auth: true, activity: true, run: stat }],
  ["/list", { method: "GET", auth: true, activity: true, run: list }],
  ["/file", { method: "GET", auth: true, activity: true, run: file }],
  ["/shutdown", { method: "POST", auth: true, activity: false, run: shutdown }],
]);

// Reporting existence is the point of /stat, so a missing path inside root is
// a normal answer ({exists:false}), not an error. Outside-root stays a 403.
async function stat(d, req, res, query) {
  let abs;
  try {
    abs = await d.resolve(query.get("path") ?? "");
  } catch (err) {
    if (err instanceof PathError && err.code === "missing") return sendJSON(res, 200, { exists: false });
    throw err;
  }
  const info = await fs.stat(abs).catch(() => null);
  if (!info) return sendJSON(res, 200, { exists: false });
  const isDir = info.isDirectory();
  sendJSON(res, 200, {
    exists: true,
    isDir,
    path: abs,
    name: path.basename(abs),
    size: isDir ? 0 : info.size,
    type: isDir ? "" : mimeType(abs),
    mtime: Math.round(info.mtimeMs),
  });
}

async function list(d, req, res, query) {
  const glob = query.get("glob") ?? "";
  let pattern = null;
  if (glob) {
    try {
      pattern = globToRegExp(glob);
    } catch (err) {
      return sendError(res, 400, err.message);
    }
  }
  const dir = await d.resolve(query.get("path") ?? "");
  if (!(await fs.stat(dir)).isDirectory()) return sendError(res, 400, "not a directory");

  const dirents = await fs.readdir(dir, { withFileTypes: true });
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const entries = [];
  let truncated = false;
  for (const de of dirents) {
    if (pattern && !pattern.test(de.name)) continue;
    if (entries.length >= MAX_LIST_ENTRIES) {
      truncated = true;
      break;
    }
    const full = path.join(dir, de.name);
    let info = null;
    if (de.isFile()) {
      info = await fs.lstat(full).catch(() => null);
    } else if (de.isSymbolicLink()) {
      // Follow a link only when it stays inside root; otherwise list the name
      // and nothing about whatever it points at.
      info = await d.resolve(full).then((real) => fs.stat(real)).catch(() => null);
    }
    const isDir = de.isDirectory() || Boolean(info?.isDirectory());
    const entry = { name: de.name, isDir };
    if (info && !isDir) entry.size = info.size;
    entries.push(entry);
  }
  sendJSON(res, 200, { dir, entries, truncated });
}

async function file(d, req, res, query) {
  const abs = await d.resolve(query.get("path") ?? "");
  const info = await fs.stat(abs);
  if (info.isDirectory()) return sendError(res, 400, "is a directory");

  let handle;
  try {
    handle = await fs.open(abs, "r");
  } catch (err) {
    if (err.code === "EACCES") return sendError(res, 403, "permission denied");
    throw err;
  }
  d.log(`read ${abs} (${humanSize(info.size)})`);
  const type = mimeType(abs);
  res.writeHead(200, {
    "Content-Type": type || "application/octet-stream",
    "Content-Length": info.size,
    "Last-Modified": new Date(info.mtimeMs).toUTCString(),
    "Cache-Control": "no-store",
    // The real name and type, so the page gets the same File a native picker
    // would produce (an unknown extension has type "", not octet-stream).
    "X-Filebridge-Name": encodeURIComponent(path.basename(abs)),
    "X-Filebridge-Type": type,
  });
  try {
    await pipeline(handle.createReadStream(), res);
  } catch {
    // The client went away mid-transfer; the stream already closed the file.
  }
}

function shutdown(d, req, res) {
  // Answer first, then stop, so the caller sees the 200.
  res.once("finish", () => d.onShutdown("stopped from the extension"));
  sendJSON(res, 200, { ok: true, stopping: true });
}

// ---------------------------------------------------------------------------
// Helpers

/** Wrong-token throttle. A full sweep of 6-digit tokens takes ~70 days at 10/min. */
class FailLimiter {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
    this.count = 0;
    this.resetAt = 0;
  }

  /** Record one wrong guess; true when the caller is now over the limit. */
  fail(now = Date.now()) {
    if (now >= this.resetAt) {
      this.count = 0;
      this.resetAt = now + this.windowMs;
    }
    this.count++;
    return this.count > this.max;
  }

  reset() {
    this.count = 0;
  }
}

/**
 * Translate a shell-style glob (*, ?, [abc], [!abc], \x) into an anchored
 * RegExp matched against a single file name.
 * @throws {Error} on an unclosed "["
 */
export function globToRegExp(glob) {
  let re = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "[") {
      let j = i + 1;
      let negate = false;
      if (glob[j] === "!" || glob[j] === "^") {
        negate = true;
        j++;
      }
      // A "]" right after the opening bracket is a literal member.
      const close = glob.indexOf("]", j + 1);
      if (close === -1) throw new Error(`bad glob "${glob}": unclosed [`);
      const members = glob.slice(j, close).replace(/[\\\]\[^]/g, (m) => `\\${m}`);
      re += `[${negate ? "^" : ""}${members}]`;
      i = close;
    } else if (c === "\\" && i + 1 < glob.length) {
      re += escapeRegExp(glob[++i]);
    } else {
      re += escapeRegExp(c);
    }
  }
  return new RegExp(`${re}$`, "s");
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

function sendJSON(res, status, body, headers = {}) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(json),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(json);
}

function sendError(res, status, message, headers) {
  sendJSON(res, status, { error: message }, headers);
}
