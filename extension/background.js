// botdrop service worker: the only part of the extension that talks to
// botdrop daemons.
//
//   discovery  Daemons sit on the first free port in PORT_FIRST..+PORT_COUNT.
//              Each scan probes the whole range for the public /hello.
//   tokens     A keyring in chrome.storage.session (memory only, unreadable by
//              content scripts) maps daemon id -> token. Tokens come from the
//              popup or from window.botdrop.unlock(); they never pass
//              through a web page's DOM.
//   picker     Routes a typed path to the unlocked daemon that serves it.
//   pages      window.botdrop calls arrive from the content script with
//              the token that page presented, and go to the daemon it opened.
//   bytes      Files stream over a runtime Port in base64 chunks with
//              acknowledgements, so size is not bounded by one message.
//
// MV3 workers are stopped when idle, so nothing here relies on staying alive:
// the scan cache is rebuilt on demand and the keyring lives in storage.

"use strict";

// Keep in sync with backend/ports.js (backend/test/sync.test.js checks).
const PORT_FIRST = 8765;
const PORT_COUNT = 20;

const PROBE_TIMEOUT_MS = 700;
const SCAN_TTL_MS = 2500;
const CHUNK_BYTES = 4 * 1024 * 1024;
const CHUNKS_IN_FLIGHT = 3;
const KEY_KEEP_MS = 24 * 60 * 60 * 1000; // a stopped daemon's token, kept in case it restarts with --token
const ICONS = {
  on: { 16: "icons/icon-16.png", 32: "icons/icon-32.png", 48: "icons/icon-48.png", 128: "icons/icon-128.png" },
  off: { 16: "icons/idle-16.png", 32: "icons/idle-32.png", 48: "icons/idle-48.png", 128: "icons/idle-128.png" },
};

const origin = (port) => `http://127.0.0.1:${port}`;
const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const digits = (value) => String(value ?? "").replace(/\D+/g, "");

const NO_AUTOMATION = "that token belongs to a server started without --automation; restart it with --automation";

class DaemonError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Discovery

let cache = { at: 0, servers: [] };
let scanning = null;

/** Running daemons, each with `unlocked` (we hold its token). Cached briefly. */
function listServers(fresh = false) {
  if (!fresh && Date.now() - cache.at < SCAN_TTL_MS) return Promise.resolve(cache.servers);
  scanning ??= scan().finally(() => (scanning = null));
  return scanning;
}

function invalidate() {
  cache.at = 0;
}

async function scan() {
  const ports = Array.from({ length: PORT_COUNT }, (_, i) => PORT_FIRST + i);
  const found = (await Promise.all(ports.map(probe))).filter(Boolean);
  const keys = await reconcileKeys(found);
  const servers = found.map((s) => ({ ...s, unlocked: keys.some((k) => k.id === s.id) }));
  cache = { at: Date.now(), servers };
  updateAction(servers);
  return servers;
}

async function probe(port) {
  try {
    const res = await fetch(`${origin(port)}/hello`, { cache: "no-store", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    if (!res.ok) return null;
    const hello = await res.json();
    return hello?.app === "botdrop" && hello.port === port ? hello : null;
  } catch {
    return null;
  }
}

/** What a page or the popup may know about a daemon. */
function describeServer(s) {
  return { id: s.id, port: s.port, root: s.root, version: s.version, automation: s.automation };
}

// ---------------------------------------------------------------------------
// Keyring: [{id, port, root, token, at}] in chrome.storage.session

let keyLock = Promise.resolve();

async function readKeys() {
  const { keys } = await chrome.storage.session.get("keys");
  return Array.isArray(keys) ? keys : [];
}

/** Serialise read-modify-write of the keyring. `fn` returns the new list, or null for no change. */
function mutateKeys(fn) {
  const run = keyLock.then(async () => {
    const keys = await readKeys();
    const next = await fn(keys);
    if (next) await chrome.storage.session.set({ keys: next });
    return next ?? keys;
  });
  keyLock = run.catch(() => {});
  return run;
}

function reconcileKeys(found) {
  return mutateKeys(async (keys) => {
    const live = new Set(found.map((s) => s.id));
    const now = Date.now();
    let changed = false;
    for (const s of found) {
      const held = keys.find((k) => k.id === s.id);
      if (held) {
        if (now - held.at > 10 * 60_000) {
          held.at = now; // still alive: keep its token from going stale
          changed = true;
        }
        continue;
      }
      // A daemon we hold no token for. If an earlier daemon on the same folder
      // was unlocked, this may be it restarted with a pinned --token: try once.
      const earlier = keys.filter((k) => k.root === s.root && !live.has(k.id)).sort((a, b) => b.at - a.at);
      for (const k of earlier) {
        const result = await checkToken(s.port, k.token);
        if (result === "ok") {
          Object.assign(k, { id: s.id, port: s.port, at: now });
          changed = true;
          break;
        }
        if (result === "wrong") {
          keys.splice(keys.indexOf(k), 1);
          changed = true;
        }
      }
    }
    const kept = keys.filter((k) => live.has(k.id) || now - k.at < KEY_KEEP_MS);
    return changed || kept.length !== keys.length ? kept : null;
  });
}

async function checkToken(port, token) {
  try {
    const res = await fetch(`${origin(port)}/auth`, {
      headers: bearer(token),
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    await res.body?.cancel();
    if (res.ok) return "ok";
    if (res.status === 429) return "limited";
    return res.status === 401 ? "wrong" : "error";
  } catch {
    return "error";
  }
}

/**
 * Find the running daemon that accepts `token`, remember the token for it and
 * return it. Daemons whose token we already hold are not asked: it is theirs,
 * so this one is not, and every wrong guess counts against their limiter.
 */
async function serverForToken(raw, { forPage = false } = {}) {
  const token = digits(raw);
  if (token.length < 4 || token.length > 12) throw new Error("that is not a botdrop token (4-12 digits, like 123-456)");
  const servers = await listServers(true);
  if (!servers.length) throw new Error("no botdrop server is running");

  const keys = await readKeys();
  const heldFor = (s) => keys.find((k) => k.id === s.id);
  const known = servers.find((s) => heldFor(s)?.token === token);
  if (known) {
    if (forPage && !known.automation) throw new Error(NO_AUTOMATION);
    return known;
  }

  const candidates = servers.filter((s) => !heldFor(s));
  if (forPage) candidates.sort((a, b) => Number(b.automation) - Number(a.automation));
  let limited = false;
  for (const s of candidates) {
    const result = await checkToken(s.port, token);
    if (result === "ok") {
      // A page may only open a server started with --automation, and a refused
      // page must not unlock the folder for the picker either.
      if (forPage && !s.automation) throw new Error(NO_AUTOMATION);
      await mutateKeys((ks) => [
        ...ks.filter((k) => k.id !== s.id),
        { id: s.id, port: s.port, root: s.root, token, at: Date.now() },
      ]);
      invalidate();
      return s;
    }
    if (result === "limited") limited = true;
  }
  if (limited) throw new Error("too many wrong tokens; wait a minute and try again");
  if (!candidates.length) throw new Error("every running server is already unlocked");
  throw new Error("no running botdrop server accepted that token");
}

// ---------------------------------------------------------------------------
// Talking to one daemon

async function daemonJSON(server, token, endpoint, params) {
  const res = await fetch(`${origin(server.port)}${endpoint}?${new URLSearchParams(params)}`, {
    headers: bearer(token),
    cache: "no-store",
  });
  if (res.ok) return res.json();
  const body = await res.json().catch(() => ({}));
  throw new DaemonError(explain(res.status, params.path ?? "", server, body), res.status);
}

/** A daemon status code, said as what to do about it. */
function explain(status, path, server, body = {}) {
  const what = path || "(the folder itself)";
  switch (status) {
    case 400:
      return `${body.error ?? "bad request"}: ${what}`;
    case 401:
      return "the server refused the token (was it restarted with a new one?)";
    case 403:
      return body.error === "permission denied"
        ? `permission denied: ${what}`
        : `${what} is outside the served folder ${server.root}`;
    case 404:
      return `no such file: ${what}`;
    case 429:
      return "too many wrong tokens; wait a minute and try again";
    default:
      return `the botdrop server failed (HTTP ${status})`;
  }
}

/** The daemon a page unlocked, following it if it restarted with the same token. */
async function pageServer(token, id) {
  const servers = await listServers();
  let server = servers.find((s) => s.id === id);
  if (!server) {
    try {
      server = await serverForToken(token, { forPage: true });
    } catch {
      throw new Error("the server this page unlocked has stopped; start it again and call unlock() with its token");
    }
  }
  if (!server.automation) throw new Error("that server was started without --automation");
  return server;
}

// ---------------------------------------------------------------------------
// Picker routing

/** The unlocked daemon whose root holds an absolute path; the deepest root wins. */
function ownerOf(servers, p) {
  return servers
    .filter((s) => p === s.root || p.startsWith(s.root.endsWith("/") ? s.root : `${s.root}/`))
    .sort((a, b) => b.root.length - a.root.length)[0];
}

/**
 * Check a path typed into the picker. An absolute path goes to the daemon
 * whose root holds it; anything else (relative, "~", or an absolute path that
 * only aliases into a root) is asked of every unlocked daemon, first hit in
 * port order wins.
 */
async function pickerStat(raw) {
  const p = String(raw ?? "").trim();
  if (!p) return { exists: false };
  const servers = await listServers();
  const keys = await readKeys();
  const tokenFor = (s) => keys.find((k) => k.id === s.id)?.token;
  const open = servers.filter(tokenFor);
  if (!open.length) return { exists: false, problem: servers.length ? "locked" : "none" };

  const owner = p.startsWith("/") ? ownerOf(open, p) : null;
  const candidates = owner ? [owner] : open;
  const answers = await Promise.all(
    candidates.map((s) =>
      daemonJSON(s, tokenFor(s), "/stat", { path: p }).then(
        (stat) => ({ s, stat }),
        (err) => ({ s, err }),
      ),
    ),
  );
  const hit = answers.find((a) => a.stat?.exists);
  if (hit) return { ...hit.stat, server: describeServer(hit.s) };

  if (p.startsWith("/") && !owner) {
    const locked = ownerOf(
      servers.filter((s) => !tokenFor(s)),
      p,
    );
    if (locked) return { exists: false, problem: "locked-root", root: locked.root };
    if (answers.every((a) => a.err?.status === 403)) return { exists: false, problem: "outside" };
  }
  const failure = answers.find((a) => a.err && a.err.status !== 403 && a.err.status !== 404);
  if (failure && candidates.length === 1) return { exists: false, problem: "error", message: failure.err.message };
  return { exists: false };
}

// ---------------------------------------------------------------------------
// Streaming file bytes to a content script
//
// Port "read". The content script sends {type:"read", files:[{id, path}],
// token?}; with a token the files come from the daemon that page unlocked,
// without one from the keyring (the picker). Replies, per file:
//   {type:"file", index, name, path, mime, size, lastModified}
//   {type:"chunk", index, data}   base64, at most CHUNK_BYTES decoded
//   {type:"done", index}
// then {type:"end"}, or {type:"error", message} at any point. The reader
// answers every chunk with {type:"ack"}; at most CHUNKS_IN_FLIGHT are unacked.

class Flow {
  constructor(port) {
    this.port = port;
    this.credits = CHUNKS_IN_FLIGHT;
    this.wake = null;
    this.closed = false;
    port.onDisconnect.addListener(() => {
      this.closed = true;
      this.wake?.();
    });
  }

  post(msg) {
    if (!this.closed) this.port.postMessage(msg);
  }

  ack() {
    this.credits++;
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  async send(msg) {
    while (this.credits <= 0 && !this.closed) await new Promise((r) => (this.wake = r));
    if (this.closed) throw new Error("the page stopped reading");
    this.credits--;
    this.port.postMessage(msg);
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "read" || !port.sender?.tab) return port.disconnect();
  const flow = new Flow(port);
  port.onMessage.addListener((msg) => {
    if (msg?.type === "ack") return flow.ack();
    if (msg?.type !== "read") return;
    streamFiles(flow, msg).catch((err) => {
      flow.post({ type: "error", message: errorText(err) });
    });
  });
});

async function streamFiles(flow, { files, token }) {
  if (!Array.isArray(files) || !files.length) throw new Error("no files asked for");
  const servers = await listServers();
  const keys = token ? [] : await readKeys();

  for (let index = 0; index < files.length; index++) {
    const { id, path } = files[index];
    let server;
    let auth;
    if (token) {
      server = await pageServer(token, id);
      auth = token;
    } else {
      server = servers.find((s) => s.id === id);
      auth = keys.find((k) => k.id === id)?.token;
      if (!server || !auth) throw new Error("that folder's server stopped or is locked; check the botdrop popup");
    }

    const res = await fetch(`${origin(server.port)}/file?${new URLSearchParams({ path })}`, {
      headers: bearer(auth),
      cache: "no-store",
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new DaemonError(explain(res.status, path, server, body), res.status);
    }
    flow.post({
      type: "file",
      index,
      path,
      name: decodeURIComponent(res.headers.get("X-Botdrop-Name") ?? "") || path.split("/").pop(),
      mime: res.headers.get("X-Botdrop-Type") ?? "",
      size: Number(res.headers.get("Content-Length")) || 0,
      lastModified: Date.parse(res.headers.get("Last-Modified") ?? "") || Date.now(),
    });

    const reader = res.body.getReader();
    const buffer = new Uint8Array(CHUNK_BYTES);
    let filled = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let offset = 0; offset < value.length; ) {
          const n = Math.min(value.length - offset, CHUNK_BYTES - filled);
          buffer.set(value.subarray(offset, offset + n), filled);
          filled += n;
          offset += n;
          if (filled === CHUNK_BYTES) {
            await flow.send({ type: "chunk", index, data: toBase64(buffer) });
            filled = 0;
          }
        }
      }
      if (filled) await flow.send({ type: "chunk", index, data: toBase64(buffer.subarray(0, filled)) });
    } catch (err) {
      reader.cancel().catch(() => {});
      throw err;
    }
    flow.post({ type: "done", index });
  }
  flow.post({ type: "end" });
}

function toBase64(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// ---------------------------------------------------------------------------
// Toolbar button

let lastAction = "";

function updateAction(servers) {
  const locked = servers.filter((s) => !s.unlocked).length;
  const state = `${servers.length}/${locked}`;
  if (state === lastAction) return;
  lastAction = state;

  const n = servers.length;
  chrome.action.setIcon({ path: n ? ICONS.on : ICONS.off }).catch(() => {});
  chrome.action.setBadgeText({ text: n ? String(n) : "" });
  // Dark badge: all set. Yellow badge: a server is waiting for its token.
  chrome.action.setBadgeBackgroundColor({ color: locked ? "#F5C400" : "#1F2833" });
  chrome.action.setBadgeTextColor?.({ color: locked ? "#1F2833" : "#FFFFFF" });
  const title = !n
    ? "botdrop: no folder is being served"
    : `botdrop: ${n} folder${n === 1 ? "" : "s"} served${locked ? `, ${locked} locked` : ""}`;
  chrome.action.setTitle({ title });
}

// ---------------------------------------------------------------------------
// Messages

// Extension pages (the popup, even when opened in a tab) vs content scripts on web pages.
const fromPopup = (sender) => sender.id === chrome.runtime.id && Boolean(sender.url?.startsWith(chrome.runtime.getURL("")));
const fromTab = (sender) => Boolean(sender.tab) && !fromPopup(sender);

const HANDLERS = {
  // Anyone in the extension: the servers and the interception setting.
  async state({ fresh }) {
    const [servers, settings] = await Promise.all([listServers(Boolean(fresh)), chrome.storage.local.get("intercept")]);
    return { servers: servers.map((s) => ({ ...s, pid: undefined })), intercept: settings.intercept !== false };
  },

  // Popup only.
  async unlock({ token }, sender) {
    if (!fromPopup(sender)) throw new Error("not allowed");
    return { server: describeServer(await serverForToken(token)) };
  },
  async stop({ id }, sender) {
    if (!fromPopup(sender)) throw new Error("not allowed");
    const server = (await listServers(true)).find((s) => s.id === id);
    if (!server) return {};
    const token = (await readKeys()).find((k) => k.id === id)?.token;
    if (!token) throw new Error("unlock this server first: stopping it needs its token");
    const res = await fetch(`${origin(server.port)}/shutdown`, { method: "POST", headers: bearer(token), cache: "no-store" });
    if (!res.ok) throw new Error(explain(res.status, "", server));
    invalidate();
    return {};
  },

  // Content scripts: the picker.
  async stat({ path }, sender) {
    if (!fromTab(sender)) throw new Error("not allowed");
    return { result: await pickerStat(path) };
  },
  async openPopup(msg, sender) {
    if (!fromTab(sender)) throw new Error("not allowed");
    await chrome.action.openPopup({ windowId: sender.tab.windowId });
    return {};
  },

  // Content scripts in iframes: the picker opens in the top frame instead.
  async hostPicker({ ref, mode, accept, multiple }, sender) {
    if (!fromTab(sender) || !sender.frameId) throw new Error("not allowed");
    const request = {
      type: "showPicker",
      ref: String(ref),
      mode: mode === "drop" ? "drop" : "input",
      accept: String(accept ?? ""),
      multiple: Boolean(multiple),
      origin: sender.origin ?? "",
      documentId: sender.documentId,
      frameId: sender.frameId,
    };
    return { shown: Boolean((await toFrame(sender.tab.id, { frameId: 0 }, request)).shown) };
  },
  async deliver({ ref, documentId, frameId, action, entries }, sender) {
    if (!fromTab(sender) || sender.frameId !== 0) throw new Error("not allowed");
    const target = documentId ? { documentId } : { frameId };
    await toFrame(sender.tab.id, target, { type: "deliver", ref, action, entries }, GONE).catch((err) => {
      throw new Error(/channel closed|No (frame|document)/i.test(err.message) ? GONE : err.message);
    });
    return {};
  },
  async pickerProgress({ ref, loaded, total }, sender) {
    if (!fromTab(sender) || !sender.frameId) throw new Error("not allowed");
    await toFrame(sender.tab.id, { frameId: 0 }, { type: "pickerProgress", ref, loaded, total });
    return {};
  },
  async dropKey(msg, sender) {
    if (!fromTab(sender) || !sender.frameId) throw new Error("not allowed");
    await toFrame(sender.tab.id, { frameId: 0 }, { type: "dropHere" });
    return {};
  },
  async pointerAt({ at }, sender) {
    if (!fromTab(sender) || !sender.frameId) throw new Error("not allowed");
    const when = Math.min(Number(at) || 0, Date.now());
    const last = pointerFrames.get(sender.tab.id);
    if (last && last.at >= when) return {};
    const target = sender.documentId ? { documentId: sender.documentId } : { frameId: sender.frameId };
    pointerFrames.set(sender.tab.id, { target, at: when });
    return {};
  },
  async dropAtPointer({ since }, sender) {
    if (!fromTab(sender) || sender.frameId !== 0) throw new Error("not allowed");
    const last = pointerFrames.get(sender.tab.id);
    if (!last || last.at <= Number(since)) return { routed: false };
    try {
      await toFrame(sender.tab.id, last.target, { type: "dropHere" });
      return { routed: true };
    } catch {
      return { routed: false }; // that frame has gone
    }
  },
  async dropInto({ nonce }, sender) {
    if (!fromTab(sender)) throw new Error("not allowed");
    await toFrame(sender.tab.id, await childFrame(nonce, sender), { type: "dropHere" });
    return {};
  },
  async frameHello({ nonce }, sender) {
    if (!fromTab(sender) || !sender.frameId || typeof nonce !== "string") throw new Error("not allowed");
    frameNonces.arrived(nonce, { tabId: sender.tab.id, documentId: sender.documentId, frameId: sender.frameId });
    return {};
  },

  // Content scripts, on behalf of a page using window.botdrop.
  // frameOp: a page's attach/attachMany/drop sent into one of its iframes
  // (botdrop.frame). The frame reads with the page's token for that one call.
  async frameOp({ nonce, frames, job }, sender) {
    if (!fromTab(sender) || !Array.isArray(frames)) throw new Error("not allowed");
    const target = await childFrame(nonce, sender);
    const res = await toFrame(sender.tab.id, target, { type: "frameOp", frames, job });
    return { result: res.result };
  },
  async pageUnlock({ token }, sender) {
    if (!fromTab(sender)) throw new Error("not allowed");
    return { server: describeServer(await serverForToken(token, { forPage: true })) };
  },
  async pageStat({ token, id, path }, sender) {
    if (!fromTab(sender)) throw new Error("not allowed");
    const server = await pageServer(token, id);
    return { server: describeServer(server), result: await daemonJSON(server, token, "/stat", { path: path ?? "" }) };
  },
  async pageList({ token, id, path, glob }, sender) {
    if (!fromTab(sender)) throw new Error("not allowed");
    const server = await pageServer(token, id);
    const params = { path: path ?? "" };
    if (glob) params.glob = glob;
    return { server: describeServer(server), result: await daemonJSON(server, token, "/list", params) };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = Object.hasOwn(HANDLERS, msg?.type) ? HANDLERS[msg.type] : null;
  if (!handler) return false;
  handler(msg, sender).then(
    (value) => sendResponse({ ok: true, ...value }),
    (err) => sendResponse({ ok: false, error: errorText(err) }),
  );
  return true; // answer asynchronously
});

const GONE = "the frame that asked for files has gone away";

// tabId -> {target, at}: the iframe the pointer last moved in, for the drop
// shortcut. In memory only; losing it makes the shortcut drop on the top page.
const pointerFrames = new Map();
chrome.tabs.onRemoved.addListener((tabId) => pointerFrames.delete(tabId));
const NOT_IN_FRAME = "botdrop is not running in that frame (still loading, or a page Chrome keeps extensions out of)";

// A parent frame names one of its iframes by posting it a nonce; the iframe's
// content script reports the nonce here ("frameHello") and the parent's
// request carries it. Either message may arrive first.
const frameNonces = {
  seen: new Map(), // nonce -> {tabId, documentId, frameId}
  waiting: new Map(), // nonce -> resolve
  arrived(nonce, frame) {
    const wake = this.waiting.get(nonce);
    if (wake) return wake(frame);
    this.seen.set(nonce, frame);
    setTimeout(() => this.seen.delete(nonce), 5000);
  },
  take(nonce, ms = 2000) {
    const frame = this.seen.get(nonce);
    this.seen.delete(nonce);
    if (frame) return Promise.resolve(frame);
    return new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        this.waiting.delete(nonce);
        resolve(value);
      };
      const timer = setTimeout(() => done(null), ms);
      this.waiting.set(nonce, done);
    });
  },
};

/** The child frame of `sender` that answered `nonce`, as a tabs.sendMessage target. */
async function childFrame(nonce, sender) {
  const frame = typeof nonce === "string" ? await frameNonces.take(nonce) : null;
  if (!frame || frame.tabId !== sender.tab.id || frame.frameId === sender.frameId) throw new Error(NOT_IN_FRAME);
  return frame.documentId ? { documentId: frame.documentId } : { frameId: frame.frameId };
}

/** Send to one frame's content script in a tab and return its answer. */
async function toFrame(tabId, target, msg, missing = NOT_IN_FRAME) {
  let res;
  try {
    res = await chrome.tabs.sendMessage(tabId, msg, target);
  } catch (err) {
    throw new Error(/Receiving end|Could not establish/.test(errorText(err)) ? missing : errorText(err));
  }
  if (!res?.ok) throw new Error(res?.error ?? "no answer from the frame");
  return res;
}

function errorText(err) {
  return String(err?.message ?? err);
}

// Paint the toolbar button as soon as the worker starts.
chrome.runtime.onStartup.addListener(() => listServers(true));
chrome.runtime.onInstalled.addListener(() => listServers(true));
listServers(true);
