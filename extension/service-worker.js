// filebridge — service worker (background)
//
// Responsibilities:
//   - Own the token from chrome.storage (entered in the picker modal).
//   - Be the ONLY component that talks to the backend. All backend requests
//     originate here because the extension's host_permissions authorize the
//     SW's cross-origin fetch to 127.0.0.1 WITHOUT any CORS handshake — a
//     content-script fetch would carry the page's origin and be unusable.
//   - Track backend *availability* (is the port open?) separately from
//     *authentication* (is the token valid?). Availability is all that gates
//     interception; the token is supplied later, in the modal.
//   - Reflect state on the toolbar badge.
//
// Health cadence: MV3 service workers are evicted when idle, so we do NOT rely
// on setInterval for the 30s poll. Content scripts ping us on their own 30s
// timer (page-lived, reliable), and we also re-check on tab activation.

const BACKEND_PORT = 8765; // fixed on both sides; nothing to configure
const HEALTH_TIMEOUT_MS = 500; // a dead backend must fail fast
const HEALTH_TTL_MS = 4000; // treat a cached health result as fresh this long

/** @type {{token:string}} */
let config = { token: "" };

/**
 * available: got any HTTP response from the port (daemon is running).
 * authed:    the token was accepted (200 from /health).
 * root:      the served root, known only when authed.
 */
let health = { available: false, authed: false, automation: false, root: null, checkedAt: 0, error: null };

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

async function loadConfig() {
  const stored = await chrome.storage.local.get(["token"]);
  config = { token: typeof stored.token === "string" ? stored.token : "" };
}

// Re-check immediately when the user saves a token from the modal.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.token) {
    config.token = changes.token.newValue || "";
    health.checkedAt = 0;
    pollHealth(true);
  }
});

function baseUrl() {
  return `http://127.0.0.1:${BACKEND_PORT}`;
}

function authHeaders() {
  return config.token ? { Authorization: `Bearer ${config.token}` } : {};
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

async function pollHealth(force = false) {
  const now = Date.now();
  if (!force && now - health.checkedAt < HEALTH_TTL_MS) {
    return health; // still fresh; don't hammer the backend
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    // Send the token if we have one — a 200 tells us both available AND authed
    // (and gives us the root). A 401/403 still means the port is open.
    const res = await fetch(`${baseUrl()}/health`, {
      headers: authHeaders(),
      signal: controller.signal,
      cache: "no-store",
    });
    if (res.ok) {
      const body = await res.json();
      health = {
        available: true,
        authed: true,
        // Older daemons have no `automation` field; absent means off, which is
        // the safe default — the API stays inert rather than opening up.
        automation: body.automation === true,
        root: body.root || null,
        checkedAt: Date.now(),
        error: null,
      };
    } else {
      health = { available: true, authed: false, automation: false, root: null, checkedAt: Date.now(), error: `HTTP ${res.status}` };
    }
  } catch (err) {
    health = {
      available: false,
      authed: false,
      automation: false,
      root: null,
      checkedAt: Date.now(),
      error: err && err.name === "AbortError" ? "timeout" : String((err && err.message) || err),
    };
  } finally {
    clearTimeout(timer);
  }
  updateBadge();
  return health;
}

function updateBadge() {
  try {
    if (health.available && health.authed) {
      chrome.action.setBadgeText({ text: "on" });
      chrome.action.setBadgeBackgroundColor({ color: "#137333" }); // green
      chrome.action.setTitle({ title: `filebridge — connected\n${health.root || ""}` });
    } else if (health.available) {
      chrome.action.setBadgeText({ text: "•" });
      chrome.action.setBadgeBackgroundColor({ color: "#b06000" }); // amber: needs token
      chrome.action.setTitle({ title: "filebridge — running, enter your token in the picker" });
    } else {
      chrome.action.setBadgeText({ text: "off" });
      chrome.action.setBadgeBackgroundColor({ color: "#9aa0a6" }); // grey
      chrome.action.setTitle({ title: `filebridge — not running${health.error ? " (" + health.error + ")" : ""}` });
    }
  } catch (_) {
    // action APIs unavailable in some contexts; ignore.
  }
}

// Re-check on tab activation (works without the "tabs" permission — we only
// need the event, not the tab's URL).
chrome.tabs.onActivated.addListener(() => pollHealth(true));
chrome.runtime.onStartup.addListener(async () => {
  await loadConfig();
  pollHealth(true);
});
chrome.runtime.onInstalled.addListener(async () => {
  await loadConfig();
  pollHealth(true);
});

// ---------------------------------------------------------------------------
// Backend calls used by the content script
// ---------------------------------------------------------------------------

// Check whether a path exists on the backend without transferring any bytes.
// Returns { exists, isDir, name, size } (existence-only fields when absent).
async function statPath(path) {
  const url = `${baseUrl()}/stat?path=${encodeURIComponent(path || "")}`;
  const res = await fetch(url, { headers: authHeaders(), cache: "no-store" });
  if (!res.ok) throw new Error(describeHttp(res.status, path, "stat"));
  return res.json(); // { exists, isDir?, name?, size? }
}

// Turn a status code into something that says what to DO. "fetch failed: HTTP
// 403" makes a caller go read the daemon's source to find out it means "outside
// --root"; saying so directly is the difference between a five-second fix and a
// detour.
function describeHttp(status, path, what) {
  switch (status) {
    case 401:
      return "unauthorized — wrong or missing token";
    case 403:
      return `outside the served root: ${path} (widen --root, or use a path inside it)`;
    case 404:
      return `no such file: ${path}`;
    case 400:
      return `bad path: ${path}`;
    case 429:
      return "too many wrong tokens — wait a minute and retry";
    default:
      return `${what} failed: HTTP ${status}`;
  }
}

// Fetch one file and return it base64-encoded. base64 because chrome.runtime
// messaging is JSON-serialized (an ArrayBuffer would arrive as {}); the content
// script decodes it back to an ArrayBuffer and hands THAT to the MAIN world via
// structured-clone postMessage, which preserves binary.
async function fetchFileB64(path) {
  const url = `${baseUrl()}/file?path=${encodeURIComponent(path)}`;
  const res = await fetch(url, { headers: authHeaders(), cache: "no-store" });
  if (!res.ok) throw new Error(describeHttp(res.status, path, "read"));
  const type = res.headers.get("Content-Type") || "application/octet-stream";
  const buf = await res.arrayBuffer();
  return { b64: arrayBufferToBase64(buf), type };
}

// List a directory's immediate children. Used only by the automation API —
// the manual picker has no browsing.
async function listDir(path, glob) {
  const qs = new URLSearchParams({ path: path || "" });
  if (glob) qs.set("glob", glob);
  const res = await fetch(`${baseUrl()}/list?${qs}`, { headers: authHeaders(), cache: "no-store" });
  if (!res.ok) {
    // 400/404 mean something more specific for a directory listing than the
    // shared wording does, so those two stay bespoke.
    if (res.status === 404) throw new Error(`no such directory: ${path || "(root)"}`);
    if (res.status === 400) throw new Error(`not a directory, or bad glob: ${path || "(root)"}`);
    throw new Error(describeHttp(res.status, path || "(root)", "list"));
  }
  return res.json(); // { dir, entries, truncated }
}

// Verify a candidate token against the daemon and, if it is right, adopt it.
// This is what lets window.filebridge.unlock() double as first-time setup: a
// browser profile that has never seen the picker still ends up connected.
// We deliberately do NOT store a token that failed — a bad guess must not
// knock out a working stored one.
async function unlockWithToken(token) {
  const candidate = String(token || "").trim();
  if (!candidate) throw new Error("no token given");
  const res = await fetch(`${baseUrl()}/health`, {
    headers: { Authorization: `Bearer ${candidate}` },
    cache: "no-store",
  });
  if (res.status === 429) throw new Error("too many wrong tokens — wait a minute and retry");
  if (!res.ok) throw new Error("wrong token");
  const body = await res.json();
  if (body.automation !== true) throw new Error("automation is disabled — restart the daemon with --automation");
  await chrome.storage.local.set({ token: candidate });
  config.token = candidate;
  health = {
    available: true,
    authed: true,
    automation: true,
    root: body.root || null,
    checkedAt: Date.now(),
    error: null,
  };
  updateBadge();
  return { root: health.root };
}

// Ask the backend to stop itself. POST (state-changing) with the token; a 200
// means it's on its way down. We then mark ourselves unavailable so the UI
// reflects it immediately rather than waiting for the next poll to time out.
async function shutdownBackend() {
  const res = await fetch(`${baseUrl()}/shutdown`, { method: "POST", headers: authHeaders(), cache: "no-store" });
  if (!res.ok) throw new Error(res.status === 401 ? "unauthorized (check token)" : `shutdown failed: HTTP ${res.status}`);
  health = { available: false, authed: false, root: null, checkedAt: Date.now(), error: "stopped" };
  updateBadge();
  return res.json().catch(() => ({ ok: true })); // body is best-effort
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000; // avoid arg-count limits on String.fromCharCode
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function basename(p) {
  const parts = p.split("/");
  return parts[parts.length - 1] || p;
}

// ---------------------------------------------------------------------------
// Message router (from content scripts, popup)
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      await loadConfig(); // cheap; keeps us correct after SW eviction/restart
      switch (msg && msg.type) {
        case "getStatus": {
          const h = await pollHealth(false);
          sendResponse({ up: h.available, authed: h.authed, automation: h.automation, root: h.root, error: h.error });
          break;
        }
        case "ping": {
          const h = await pollHealth(true);
          sendResponse({ up: h.available, authed: h.authed, automation: h.automation, root: h.root, error: h.error });
          break;
        }
        case "unlock": {
          const { root } = await unlockWithToken(msg.token);
          sendResponse({ ok: true, root });
          break;
        }
        case "list": {
          const data = await listDir(msg.path, msg.glob);
          sendResponse({ ok: true, dir: data.dir, entries: data.entries || [], truncated: !!data.truncated });
          break;
        }
        case "stat": {
          const data = await statPath(msg.path);
          sendResponse({ ok: true, exists: !!data.exists, isDir: !!data.isDir, name: data.name || "", size: data.size || 0 });
          break;
        }
        case "shutdown": {
          await shutdownBackend();
          sendResponse({ ok: true });
          break;
        }
        case "fetchFiles": {
          const files = [];
          for (const p of msg.paths || []) {
            const { b64, type } = await fetchFileB64(p);
            files.push({ name: basename(p), path: p, type, b64 });
          }
          sendResponse({ ok: true, files });
          break;
        }
        default:
          sendResponse({ ok: false, error: "unknown message type" });
      }
    } catch (err) {
      sendResponse({ ok: false, error: String((err && err.message) || err) });
    }
  })();
  return true; // keep the message channel open for the async response
});

loadConfig().then(() => pollHealth(true));
