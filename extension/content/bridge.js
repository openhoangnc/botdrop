// botdrop bridge: ISOLATED world, document_start.
//
// Sits between page.js (MAIN world, no chrome.* access) and the service
// worker. It owns:
//   - the private channel to page.js (one MessagePort, see page.js),
//   - the "is any server running" state that turns interception on,
//   - the picker (picker.js), and
//   - window.botdrop calls: the page's token lives here, never in the DOM.
//
// It runs in every frame. The picker always opens in the top frame, where it
// has the whole window, even when an iframe asked for it: the iframe's bridge
// asks the service worker to show it there ("hostPicker"), the top frame sends
// back the chosen paths ("deliver"), and the iframe reads the files itself
// and reports progress to the picker. If the top frame cannot host it (no
// content script there), the picker opens inside the iframe.

(() => {
  "use strict";

  const channel = new MessageChannel();
  window.postMessage("botdrop:connect", "*", [channel.port2]);
  const toPage = (msg) => channel.port1.postMessage(msg);
  channel.port1.onmessage = (e) => fromPage(e.data);

  let alive = true; // false once the extension is reloaded under this page
  let servers = [];
  let interceptOn = true;
  let pageAccess = null; // {token, server} after window.botdrop.unlock()
  let picker = null;
  let hosting = null; // {ref} while the open picker works for another frame
  const isTop = window === window.top;
  const remote = new Map(); // ref -> open request this frame sent to the top frame
  const grants = new Map(); // opId -> {token, id} for work the top frame sent here

  // ---- service worker ------------------------------------------------------

  async function sw(msg) {
    if (!alive) throw new Error("botdrop was updated; reload this page");
    let res;
    try {
      res = await chrome.runtime.sendMessage(msg);
    } catch (err) {
      if (!chrome.runtime?.id) shutDown();
      throw new Error(alive ? err.message : "botdrop was updated; reload this page");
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

  refresh(isTop); // frames rely on the worker's short scan cache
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
        return reject(new Error("botdrop was updated; reload this page"));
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
      if (msg?.kind === "call") toPage({ kind: "result", id: msg.id, ok: false, error: "botdrop: reload this page" });
      return;
    }
    if (msg?.kind === "open") openPicker(msg);
    else if (msg?.kind === "call") answer(msg);
    else if (msg?.kind === "dropKey") dropKey();
    else if (msg?.kind === "opDone") opDone(msg);
  }

  async function answer({ id, method, args }) {
    try {
      toPage({ kind: "result", id, ok: true, value: await pageCall(method, args ?? {}) });
    } catch (err) {
      const text = err.message.startsWith("botdrop:") ? err.message : `botdrop: ${err.message}`;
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
    if (method === "read" && args.grant) {
      const grant = grants.get(args.grant);
      if (!grant) throw new Error("that operation has ended");
      return { files: await readFiles({ token: grant.token, files: args.paths.map((path) => ({ id: grant.id, path })) }) };
    }
    if (method === "unlock") {
      const { server } = await sw({ type: "pageUnlock", token: args.token });
      pageAccess = { token: args.token, server };
      refresh(true); // the unlock also opened this folder to the picker
      return accessInfo();
    }
    if (!pageAccess) throw new Error('locked: call await window.botdrop.unlock("<token>") first');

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
      case "frameOp":
        return frameOp(args.frames, {
          op: args.op,
          args: args.args,
          token: pageAccess.token,
          id: pageAccess.server.id,
        });
      default:
        throw new Error(`unknown method ${method}`);
    }
  }

  // ---- picker --------------------------------------------------------------

  function openPicker(request) {
    if (isTop || !alive) return openHere(request);
    const ref = crypto.randomUUID();
    remote.set(ref, request);
    sw({ type: "hostPicker", ref, mode: request.mode, accept: request.accept, multiple: request.multiple }).then(
      (res) => {
        if (res.shown) return;
        remote.delete(ref);
        if (request.mode === "input") toPage({ kind: "cancel", openId: request.openId }); // one picker at a time
      },
      () => {
        // No botdrop in the top frame (an extension page, a PDF, a blocked site).
        remote.delete(ref);
        openHere(request);
      },
    );
  }

  /** Show the picker in this frame for this frame's own page. */
  function openHere({ mode, openId, accept, multiple }) {
    if (picker) {
      // One picker at a time; a second open request cancels itself.
      if (mode === "input") toPage({ kind: "cancel", openId });
      return;
    }
    showPicker({
      mode,
      accept,
      multiple,
      confirm: async (entries) => {
        const files = await readFiles(
          { files: entries.map((e) => ({ id: e.server.id, path: e.path })) },
          (loaded, total) => picker?.progress(loaded, total),
        );
        deliverFiles(mode, openId, files);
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

  /** Top frame: show the picker for a file input or dropzone in another frame. */
  function hostPicker({ ref, mode, accept, multiple, origin, documentId, frameId }) {
    if (picker) return false;
    const to = { ref, documentId, frameId };
    hosting = { ref };
    showPicker({
      mode,
      accept,
      multiple,
      origin: origin && origin !== location.origin ? origin : "",
      confirm: async (entries) => {
        await sw({ type: "deliver", ...to, action: "files", entries: entries.map((e) => ({ id: e.server.id, path: e.path })) });
        closePicker();
      },
      cancel: () => {
        sw({ type: "deliver", ...to, action: "cancel" }).catch(() => {});
        closePicker();
      },
      native: () => {
        closePicker();
        sw({ type: "deliver", ...to, action: "native" }).catch(() => {});
      },
    });
    return true;
  }

  function showPicker({ mode, accept, multiple, origin = "", confirm, cancel, native }) {
    picker = new BotdropPicker({
      mode,
      accept,
      multiple,
      origin,
      servers,
      stat: async (path) => (await sw({ type: "stat", path })).result,
      unlock: () => sw({ type: "openPopup" }).then(() => true, () => false),
      refresh: () => refresh(true),
      confirm,
      cancel,
      native,
    });
  }

  function closePicker() {
    picker?.close();
    picker = null;
    hosting = null;
  }

  function deliverFiles(mode, openId, files) {
    const payload = files.map(({ name, type, lastModified, blob }) => ({ name, type, lastModified, blob }));
    if (mode === "input") toPage({ kind: "fill", openId, files: payload });
    else toPage({ kind: "drop", files: payload });
  }

  /** Iframe: the top frame's picker answered a request this frame sent. */
  async function delivered({ ref, action, entries }) {
    const request = remote.get(ref);
    remote.delete(ref);
    if (!request) throw new Error("this frame did not ask for files");
    const { mode, openId } = request;
    if (action === "cancel") {
      if (mode === "input") toPage({ kind: "cancel", openId });
    } else if (action === "native") {
      toPage({ kind: "native", openId });
    } else {
      const files = await readFiles({ files: entries }, (loaded, total) => {
        sw({ type: "pickerProgress", ref, loaded, total }).catch(() => {});
      });
      deliverFiles(mode, openId, files);
    }
    return {};
  }

  // ---- drop shortcut ---------------------------------------------------------

  // A document gets no pointer events while the pointer is over one of its
  // out-of-process iframes, and an iframe is not always told when the pointer
  // leaves it, so no single frame knows where the pointer is. Each iframe
  // reports when it last saw the pointer (at most every 150 ms, the latest move
  // always included); the top frame compares that with its own last sighting.
  let pointer = null;
  let movedAt = 0; // last time the pointer was on this document's own content
  let reportTimer = null;
  let reportedAt = 0;
  const isFrame = (el) => el instanceof HTMLIFrameElement || el instanceof HTMLFrameElement;
  const track = (e) => {
    pointer = e.composedPath()[0];
    if (isFrame(pointer)) return; // the child frame reports for itself
    movedAt = Date.now();
    if (isTop || !alive || reportTimer) return;
    reportTimer = setTimeout(() => {
      reportTimer = null;
      reportedAt = Date.now();
      sw({ type: "pointerAt", at: movedAt }).catch(() => {});
    }, Math.max(0, reportedAt + 150 - Date.now()));
  };
  document.addEventListener("mousemove", track, true);
  document.addEventListener("mouseover", track, true);
  document.addEventListener("mouseout", (e) => e.relatedTarget || (pointer = null), true);

  /** The key was pressed in this frame; the drop goes to the frame under the pointer. */
  function dropKey() {
    if (isTop) return dropHere();
    sw({ type: "dropKey" }).catch(() => dropHere());
  }

  /** Drop here, or hand the drop to the frame under the pointer. */
  function dropHere() {
    const here = () => toPage({ kind: "dropHere" });
    const el = pointer?.isConnected ? pointer : document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    if (isFrame(el) && el.contentWindow) return void sw({ type: "dropInto", nonce: probe(el) }).catch(here);
    if (!isTop) return here();
    // The pointer may be in an iframe that this document never saw it enter.
    sw({ type: "dropAtPointer", since: movedAt }).then((res) => res.routed || here(), here);
  }

  // ---- naming a child frame to the service worker -----------------------------
  //
  // Chrome has no API that turns an <iframe> element into a frameId. So the
  // parent posts a one-off nonce into the frame's window, the frame's bridge
  // tells the worker "I got this nonce" (the worker learns its frameId from the
  // sender), and the parent's request names the nonce. The listener is in
  // place at document_start, before any page script, and swallows the message.

  /** Post a nonce into the frame; return it for the worker request. */
  function probe(el) {
    const nonce = crypto.randomUUID();
    el.contentWindow.postMessage({ botdropFrame: nonce }, "*");
    return nonce;
  }

  window.addEventListener("message", (e) => {
    const nonce = e.data?.botdropFrame;
    if (typeof nonce !== "string" || e.source !== window.parent || isTop) return;
    e.stopImmediatePropagation();
    if (alive) sw({ type: "frameHello", nonce }).catch(() => {});
  }, true);

  // ---- work routed into iframes (botdrop.frame) ------------------------------

  function resolveFrame(target) {
    let el;
    if (typeof target === "number") {
      el = document.querySelectorAll("iframe, frame")[target];
      if (!el) throw new Error(`no frame at index ${target}`);
    } else {
      el = document.querySelector(String(target));
      if (!el) throw new Error(`nothing matches ${JSON.stringify(target)}`);
    }
    if (!isFrame(el)) throw new Error("that element is not an <iframe> or <frame>");
    if (!el.contentWindow) throw new Error("that frame is not in the document");
    return probe(el);
  }

  /** Pass `job` down the chain of frames; the last one runs it. */
  async function frameOp(frames, job) {
    if (!frames.length) return runOp(job);
    const [first, ...rest] = frames;
    const res = await sw({ type: "frameOp", nonce: resolveFrame(first), frames: rest, job });
    return res.result;
  }

  const ops = new Map(); // opId -> {resolve, reject}

  function runOp({ op, args, token, id }) {
    const opId = crypto.randomUUID();
    grants.set(opId, { token, id });
    return new Promise((resolve, reject) => {
      ops.set(opId, { resolve, reject });
      toPage({ kind: "frameOp", id: opId, op, args });
    }).finally(() => grants.delete(opId));
  }

  function opDone({ id, ok, value, error }) {
    const pending = ops.get(id);
    ops.delete(id);
    if (pending) ok ? pending.resolve(value) : pending.reject(new Error(error));
  }

  // ---- from the service worker ---------------------------------------------

  const FROM_WORKER = {
    showPicker: (msg) => ({ shown: isTop && hostPicker(msg) }),
    pickerProgress: ({ ref, loaded, total }) => {
      if (hosting?.ref === ref) picker?.progress(loaded, total);
      return {};
    },
    deliver: delivered,
    dropHere: () => (dropHere(), {}),
    frameOp: async ({ frames, job }) => ({ result: await frameOp(frames, job) }),
  };

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || sender.tab || !alive) return false;
    const handler = Object.hasOwn(FROM_WORKER, msg?.type) ? FROM_WORKER[msg.type] : null;
    if (!handler) return false;
    Promise.resolve()
      .then(() => handler(msg))
      .then(
        (value) => sendResponse({ ok: true, ...value }),
        (err) => sendResponse({ ok: false, error: String(err?.message ?? err) }),
      );
    return true;
  });
})();
