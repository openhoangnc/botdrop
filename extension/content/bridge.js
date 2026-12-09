// filebridge bridge: ISOLATED world, document_start.
//
// Sits between page.js (MAIN world, no chrome.* access) and the service
// worker. It owns:
//   - the private channel to page.js (one MessagePort, see page.js),
//   - the "is any server running" state that turns interception on,
//   - the picker (picker.js), and
//   - window.filebridge calls: the page's token lives here, never in the DOM.

(() => {
  "use strict";

  const channel = new MessageChannel();
  window.postMessage("filebridge:connect", "*", [channel.port2]);
  const toPage = (msg) => channel.port1.postMessage(msg);
  channel.port1.onmessage = (e) => fromPage(e.data);

  let alive = true; // false once the extension is reloaded under this page
  let servers = [];
  let interceptOn = true;
  let pageAccess = null; // {token, server} after window.filebridge.unlock()
  let picker = null;

  // ---- service worker ------------------------------------------------------

  async function sw(msg) {
    if (!alive) throw new Error("filebridge was updated; reload this page");
    let res;
    try {
      res = await chrome.runtime.sendMessage(msg);
    } catch (err) {
      if (!chrome.runtime?.id) shutDown();
      throw new Error(alive ? err.message : "filebridge was updated; reload this page");
    }
    if (!res?.ok) throw new Error(res?.error ?? "no answer from the extension");
    return res;
  }

  /** The extension was reloaded or removed: stop intercepting for good. */
  function shutDown() {
    alive = false;
    toPage({ kind: "state", intercept: false });
    picker?.close();
  }

  async function refresh(fresh = false) {
    try {
      const state = await sw({ type: "state", fresh });
      servers = state.servers;
      interceptOn = state.intercept;
    } catch {
      servers = [];
    }
    toPage({ kind: "state", intercept: alive && interceptOn && servers.length > 0 });
    picker?.setServers(servers);
  }

  refresh(true);
  setInterval(() => document.visibilityState === "visible" && refresh(), 10_000);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && refresh());
  window.addEventListener("focus", () => refresh());
  chrome.storage.onChanged.addListener((changes, area) => area === "local" && "intercept" in changes && refresh());

  // ---- file bytes ----------------------------------------------------------

  const fromBase64 =
    typeof Uint8Array.fromBase64 === "function"
      ? (s) => Uint8Array.fromBase64(s)
      : (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  /**
   * Stream files from the service worker (see background.js "read").
   * Resolves to [{path, name, type, lastModified, blob}].
   */
  function readFiles(request, onProgress) {
    return new Promise((resolve, reject) => {
      let port;
      try {
        port = chrome.runtime.connect({ name: "read" });
      } catch (err) {
        if (!chrome.runtime?.id) shutDown();
        return reject(new Error("filebridge was updated; reload this page"));
      }
      const files = [];
      let current = null;
      let loaded = 0;
      let total = 0;
      let settled = false;
      const finish = (fn, value) => {
        settled = true;
        port.disconnect();
        fn(value);
      };

      port.onMessage.addListener((m) => {
        switch (m.type) {
          case "file":
            current = { meta: m, blobs: [], parts: [] };
            total += m.size;
            onProgress?.(loaded, total);
            break;
          case "chunk": {
            const bytes = fromBase64(m.data);
            current.parts.push(bytes);
            // Fold parts into a Blob every 32 MB so the copy can leave the JS heap.
            if (current.parts.length >= 8) current.blobs.push(new Blob(current.parts.splice(0)));
            loaded += bytes.length;
            port.postMessage({ type: "ack" });
            onProgress?.(loaded, total);
            break;
          }
          case "done": {
            const { meta, blobs, parts } = current;
            files[m.index] = {
              path: meta.path,
              name: meta.name,
              type: meta.mime,
              lastModified: meta.lastModified,
              blob: new Blob([...blobs, ...parts], { type: meta.mime }),
            };
            current = null;
            break;
          }
          case "end":
            finish(resolve, files);
            break;
          case "error":
            finish(reject, new Error(m.message));
            break;
        }
      });
      port.onDisconnect.addListener(() => {
        if (!settled) reject(new Error("the transfer stopped: the extension went away"));
      });
      port.postMessage({ type: "read", ...request });
    });
  }

  // ---- from page.js --------------------------------------------------------

  function fromPage(msg) {
    if (!alive) {
      if (msg?.kind === "call") toPage({ kind: "result", id: msg.id, ok: false, error: "filebridge: reload this page" });
      return;
    }
    if (msg?.kind === "open") openPicker(msg);
    else if (msg?.kind === "call") answer(msg);
  }

  async function answer({ id, method, args }) {
    try {
      toPage({ kind: "result", id, ok: true, value: await pageCall(method, args ?? {}) });
    } catch (err) {
      const text = err.message.startsWith("filebridge:") ? err.message : `filebridge: ${err.message}`;
      toPage({ kind: "result", id, ok: false, error: text });
    }
  }

  const accessInfo = () => ({
    unlocked: Boolean(pageAccess),
    root: pageAccess?.server.root ?? null,
    port: pageAccess?.server.port ?? null,
  });

  async function pageCall(method, args) {
    if (method === "status") return accessInfo();
    if (method === "unlock") {
      const { server } = await sw({ type: "pageUnlock", token: args.token });
      pageAccess = { token: args.token, server };
      return accessInfo();
    }
    if (!pageAccess) throw new Error('locked: call await window.filebridge.unlock("<token>") first');

    const ask = async (type, extra) => {
      const res = await sw({ type, token: pageAccess.token, id: pageAccess.server.id, ...extra });
      pageAccess.server = res.server; // follows a daemon restarted with the same --token
      return res.result;
    };
    switch (method) {
      case "stat":
        return ask("pageStat", { path: args.path });
      case "list":
        return ask("pageList", { path: args.path, glob: args.glob });
      case "read": {
        const files = await readFiles({
          token: pageAccess.token,
          files: args.paths.map((path) => ({ id: pageAccess.server.id, path })),
        });
        return { files };
      }
      default:
        throw new Error(`unknown method ${method}`);
    }
  }

  // ---- picker --------------------------------------------------------------

  function openPicker({ mode, openId, accept, multiple }) {
    if (picker) {
      // One picker at a time; a second open request cancels itself.
      if (mode === "input") toPage({ kind: "cancel", openId });
      return;
    }
    picker = new FilebridgePicker({
      mode,
      accept,
      multiple,
      servers,
      stat: async (path) => (await sw({ type: "stat", path })).result,
      unlock: () => sw({ type: "openPopup" }).then(() => true, () => false),
      refresh: () => refresh(true),
      confirm: async (entries) => {
        const files = await readFiles(
          { files: entries.map((e) => ({ id: e.server.id, path: e.path })) },
          (loaded, total) => picker?.progress(loaded, total),
        );
        const payload = files.map(({ name, type, lastModified, blob }) => ({ name, type, lastModified, blob }));
        if (mode === "input") toPage({ kind: "fill", openId, files: payload });
        else toPage({ kind: "drop", files: payload });
        closePicker();
      },
      cancel: () => {
        if (mode === "input") toPage({ kind: "cancel", openId });
        closePicker();
      },
      native: () => {
        // Close first: the page is inert while the dialog is open.
        closePicker();
        toPage({ kind: "native", openId });
      },
    });
  }

  function closePicker() {
    picker?.close();
    picker = null;
  }
})();
