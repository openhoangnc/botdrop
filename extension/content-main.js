// filebridge — MAIN world content script (document_start)
//
// This runs in the PAGE's JavaScript realm, sharing the page's prototypes and
// constructors (HTMLInputElement, File, DataTransfer, Event). That is exactly
// why the file-injection MUST happen here and not in the isolated world:
//
//   * Assigning `input.files` requires a FileList built from the PAGE realm's
//     DataTransfer. A File/FileList created in the isolated world is a
//     different realm's object; frameworks like React compare against the
//     page realm's File and silently reject foreign objects.
//   * Patching HTMLInputElement.prototype at document_start means our hooks
//     are installed before any page script runs, so page code that calls
//     input.click()/showPicker() hits our version.
//
// The MAIN world CANNOT use chrome.* APIs. It therefore knows nothing about
// the backend directly — the isolated world tells it (a) whether the backend
// is up and (b) the file bytes to inject, over window.postMessage.
//
// Fallback guarantee (the single most important requirement): if the backend
// is not known-up, EVERY patch is a transparent pass-through to the original.
// The native picker must behave exactly as if this extension were absent.
//
// This file also defines `window.filebridge`, the scripting API (see the
// AUTOMATION section near the bottom). It is inert unless the daemon was
// started with --automation AND the caller unlocked it with the token.

(() => {
  "use strict";

  // Shared message tag + channel id. The isolated world generates a random
  // channelId at startup and hands it to us in a "hello". Messages missing the
  // tag or the agreed channelId are ignored — a page script would have to
  // observe the handshake to forge one, and even then can only inject the
  // user's own file (which the page receives anyway). See README for the
  // honest limits of postMessage confidentiality.
  const TAG = "__filebridge__";
  let channelId = null;

  // Backend availability, pushed from the isolated world. Starts false so that
  // during the brief window before the isolated world reports in, we no-op to
  // the native picker.
  let backendUp = false;

  // Inputs we've intercepted, awaiting a fill, keyed by a per-open id. Each
  // carries a fresh nonce the isolated world must echo back.
  const pending = new Map();
  let openSeq = 0;

  // Last element the pointer moved over — the drop target for Phase 5 (sites
  // with no visible file input, triggered by keyboard shortcut).
  let lastPointerTarget = null;

  // Save the genuine implementations before patching.
  const origClick = HTMLInputElement.prototype.click;
  const origShowPicker = HTMLInputElement.prototype.showPicker; // may be undefined

  function randId() {
    const a = new Uint8Array(16);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function post(kind, extra) {
    // Same-window post. targetOrigin '*' is fine because the receiver
    // validates event.source === window and the TAG/channelId.
    window.postMessage(Object.assign({ source: TAG, channelId, kind }, extra), "*");
  }

  // Begin an intercepted open: register the input, tell the isolated world to
  // present its picker with the input's constraints.
  function beginOpen(input) {
    const inputId = `in_${++openSeq}`;
    const nonce = randId();
    pending.set(inputId, { input, nonce });
    post("open", {
      inputId,
      nonce,
      accept: input.getAttribute("accept") || "",
      multiple: input.multiple === true,
    });
  }

  // --- Patches --------------------------------------------------------------

  HTMLInputElement.prototype.click = function () {
    // Only intercept real file inputs, and only when the backend is up.
    if (backendUp && this.type === "file") {
      beginOpen(this);
      return; // swallow: do NOT open the native picker
    }
    return origClick.apply(this, arguments);
  };

  if (typeof origShowPicker === "function") {
    HTMLInputElement.prototype.showPicker = function () {
      if (backendUp && this.type === "file") {
        beginOpen(this);
        return;
      }
      return origShowPicker.apply(this, arguments);
    };
  }

  // Backstop for direct user clicks on a visible <input type=file> (and for
  // <label> activation, which dispatches a trusted click at the input rather
  // than calling the .click() method). Capture phase so we run before the
  // element's default activation opens the native dialog.
  document.addEventListener(
    "click",
    (e) => {
      if (!backendUp) return; // transparent no-op when backend is down
      const t = e.target;
      if (t instanceof HTMLInputElement && t.type === "file") {
        e.preventDefault();
        e.stopImmediatePropagation();
        beginOpen(t);
      }
    },
    true
  );

  // Track the hovered element for drop-mode targeting.
  document.addEventListener(
    "mousemove",
    (e) => {
      lastPointerTarget = e.target;
    },
    true
  );

  // --- Injection: assign bytes to an input ---------------------------------

  function buildFileList(files) {
    // PAGE-realm DataTransfer. dt.files is a real FileList the page accepts.
    const dt = new DataTransfer();
    for (const f of files) {
      // f.buffer is an ArrayBuffer transferred via structured clone — already
      // a page-realm-usable binary. new File() here uses the PAGE's File.
      const file = new File([f.buffer], f.name, {
        type: f.type || "application/octet-stream",
        lastModified: Date.now(),
      });
      dt.items.add(file);
    }
    return dt;
  }

  // assignFiles is the one supported way to programmatically populate a file
  // input: assign a page-realm DataTransfer's FileList, then fire the events a
  // native selection would. Shared by the picker path and the automation API.
  function assignFiles(input, files) {
    const dt = buildFileList(files);
    input.files = dt.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function fillInput(inputId, nonce, files) {
    const rec = pending.get(inputId);
    if (!rec) return;
    // The nonce must match the one we issued for this open. This is what stops
    // an unrelated page script from injecting arbitrary files into an input.
    if (rec.nonce !== nonce) return;
    pending.delete(inputId);
    assignFiles(rec.input, files);
  }

  // --- Injection: synthesize a drag-and-drop (Phase 5) ---------------------

  function synthesizeDrop(files, explicitTarget) {
    const target =
      explicitTarget ||
      (lastPointerTarget && lastPointerTarget.isConnected
        ? lastPointerTarget
        : document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2));
    if (!target) return false;

    const dt = buildFileList(files);
    // Some drop handlers read from dataTransfer.items/files; both are populated
    // by buildFileList. Fire the full sequence a real drag would produce.
    const rect = target.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    for (const type of ["dragenter", "dragover", "drop"]) {
      const ev = new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: cx,
        clientY: cy,
        dataTransfer: dt,
      });
      target.dispatchEvent(ev);
    }
    return true;
  }

  // =========================================================================
  // AUTOMATION — window.filebridge
  // =========================================================================
  //
  // Why this exists: driving the picker from a script means screenshotting a
  // modal, clicking coordinates and synthesizing keystrokes, once per file.
  // That is slow, and it breaks the moment the window is resized. This API
  // does the same work in one call with no UI at all.
  //
  // Why it is gated: it turns "this extension can read local files when the
  // user types a path" into "page JavaScript can read anything under --root".
  // Two locks, both required:
  //
  //   1. The daemon must be running with --automation. That is a deliberate
  //      act by whoever started it; a plain `filebridge --root ...` leaves the
  //      API inert and the original threat model intact.
  //   2. The caller must present the token once per document, via unlock().
  //      Pages cannot read the token (it lives in the extension's storage),
  //      and wrong guesses are throttled by the daemon's own rate limiter, so
  //      a hostile tab cannot unlock itself even while automation is on.
  //
  // Everything below is a thin client over the isolated world, which owns the
  // chrome.* access. The bytes still get assigned here, in the page realm.

  const RPC_TIMEOUT_MS = 60000; // generous: a fetchFiles call may move megabytes
  const rpcPending = new Map();
  let rpcSeq = 0;

  // Resolved once the isolated world has said hello, so an API call made before
  // the handshake waits rather than failing.
  let markReady;
  const ready = new Promise((res) => (markReady = res));

  function rpc(method, args) {
    return ready.then(
      () =>
        new Promise((resolve, reject) => {
          const id = `rpc_${++rpcSeq}`;
          const timer = setTimeout(() => {
            rpcPending.delete(id);
            reject(new Error(`filebridge: ${method} timed out`));
          }, RPC_TIMEOUT_MS);
          rpcPending.set(id, { resolve, reject, timer });
          post("rpc", { id, method, args: args || {} });
        })
    );
  }

  function settleRpc(d) {
    const rec = rpcPending.get(d.id);
    if (!rec) return;
    clearTimeout(rec.timer);
    rpcPending.delete(d.id);
    if (d.ok) rec.resolve(d.result);
    else rec.reject(new Error(d.error || "filebridge: request failed"));
  }

  // Accept a CSS selector, an element, or an index into the document's file
  // inputs — the last one because "the Nth upload slot" is how a page with a
  // row of identical inputs is actually described.
  function resolveInput(target) {
    let el = target;
    if (typeof target === "number") {
      el = document.querySelectorAll('input[type="file"]')[target];
      if (!el) throw new Error(`filebridge: no file input at index ${target}`);
    } else if (typeof target === "string") {
      el = document.querySelector(target);
      if (!el) throw new Error(`filebridge: no element matches ${JSON.stringify(target)}`);
    }
    if (!(el instanceof HTMLInputElement) || el.type !== "file") {
      throw new Error("filebridge: target is not an <input type=file>");
    }
    if (!el.isConnected) throw new Error("filebridge: target input is detached from the document");
    return el;
  }

  function resolveElement(target) {
    let el = target;
    if (typeof target === "string") {
      el = document.querySelector(target);
      if (!el) throw new Error(`filebridge: no element matches ${JSON.stringify(target)}`);
    }
    if (!(el instanceof Element)) throw new Error("filebridge: target is not an element");
    return el;
  }

  const asArray = (p) => (Array.isArray(p) ? p : [p]);

  // Fetch each path once even if several inputs want the same file.
  async function fetchByPath(paths) {
    const unique = [...new Set(paths)];
    if (!unique.length) return new Map();
    const res = await rpc("fetchFiles", { paths: unique });
    const byPath = new Map();
    // Prefer the echoed path over array position; fall back only if an older
    // extension build didn't send one.
    (res.files || []).forEach((f, i) => byPath.set(f && f.path ? f.path : unique[i], f));
    for (const p of unique) {
      if (!byPath.get(p)) throw new Error(`filebridge: no bytes returned for ${p}`);
    }
    return byPath;
  }

  const api = {
    version: "0.2.0",

    /**
     * Current backend state. Safe to call at any time, no unlock required —
     * it is how you find out whether you need one.
     * @returns {Promise<{up:boolean, authed:boolean, automation:boolean,
     *                    unlocked:boolean, root:string|null, error:string|null}>}
     */
    status: () => rpc("status"),

    /**
     * Authenticate this document. Verifies the token against the daemon and,
     * on success, stores it for the extension — so this doubles as the setup
     * step that the picker's token field would otherwise require.
     * @param {string} token e.g. "123-456" or "123456"
     * @returns {Promise<{unlocked:true, root:string}>}
     */
    unlock: (token) => rpc("unlock", { token: String(token == null ? "" : token) }),

    /** Does this path exist, and is it a file? @returns {Promise<{exists,isDir,name,size}>} */
    stat: (path) => rpc("stat", { path: String(path) }),

    /**
     * Read a file's bytes straight into the page — no input element involved.
     *
     * This exists because the useful trick of "attach a .json to a throwaway
     * input and call .text() on it" is the standard way to get bulk data into
     * a page whose CSP forbids eval, and making callers fabricate a fake file
     * input for that is silly (and hits the detached-element guard in attach).
     * @returns {Promise<ArrayBuffer>}
     */
    async readBytes(path) {
      const p = String(path);
      return (await fetchByPath([p])).get(p).buffer;
    },

    /** Read a file as UTF-8 text. @returns {Promise<string>} */
    async read(path) {
      return new TextDecoder().decode(new Uint8Array(await api.readBytes(path)));
    },

    /** Read and parse a JSON file. @returns {Promise<any>} */
    async readJSON(path) {
      return JSON.parse(await api.read(path));
    },

    /**
     * List a directory's immediate children (not recursive).
     * @param {string} [dir] absolute, or relative to --root; omit for the root
     * @param {{glob?:string}} [opts] e.g. {glob:"*.png"}
     * @returns {Promise<{dir:string, entries:Array<{name,isDir,size?}>, truncated:boolean}>}
     */
    list: (dir, opts) => rpc("list", { path: dir == null ? "" : String(dir), glob: (opts && opts.glob) || "" }),

    /**
     * Put local file(s) into a file input — no picker, no clicks.
     * @param {string|number|HTMLInputElement} target selector, index, or element
     * @param {string|string[]} paths absolute, or relative to --root
     * @returns {Promise<{files:string[]}>} the names actually attached
     */
    async attach(target, paths) {
      const input = resolveInput(target);
      const list = asArray(paths).map(String);
      if (!list.length) throw new Error("filebridge: no paths given");
      if (list.length > 1 && !input.multiple) {
        throw new Error("filebridge: that input does not accept multiple files");
      }
      const byPath = await fetchByPath(list);
      const files = list.map((p) => byPath.get(p));
      assignFiles(input, files);
      return { files: files.map((f) => f.name) };
    },

    /**
     * Attach to many inputs in ONE round trip. This is the call that turns a
     * page with eight upload slots from eight picker cycles into one line.
     * @param {Array<[target, paths]>} pairs
     * @returns {Promise<Array<{ok:boolean, files?:string[], error?:string}>>}
     */
    async attachMany(pairs) {
      if (!Array.isArray(pairs)) throw new Error("filebridge: attachMany expects an array of [target, paths]");
      // Resolve every target BEFORE fetching, so a typo in the last pair fails
      // before any bytes move rather than half-way through.
      const jobs = pairs.map(([target, paths]) => ({ target, paths: asArray(paths).map(String) }));
      const resolved = jobs.map((j) => {
        try {
          return { input: resolveInput(j.target), paths: j.paths, error: null };
        } catch (err) {
          return { input: null, paths: j.paths, error: String((err && err.message) || err) };
        }
      });
      const wanted = resolved.filter((r) => r.input).flatMap((r) => r.paths);
      const byPath = await fetchByPath(wanted);

      return resolved.map((r) => {
        if (!r.input) return { ok: false, error: r.error };
        const files = r.paths.map((p) => byPath.get(p));
        if (files.some((f) => !f)) return { ok: false, error: "filebridge: file missing from response" };
        try {
          assignFiles(r.input, files);
          return { ok: true, files: files.map((f) => f.name) };
        } catch (err) {
          return { ok: false, error: String((err && err.message) || err) };
        }
      });
    },

    /**
     * Synthesize a drag-and-drop of local file(s) onto an element — for sites
     * with a dropzone and no file input.
     * @param {string|Element} target selector or element
     * @param {string|string[]} paths
     */
    async drop(target, paths) {
      const el = resolveElement(target);
      const list = asArray(paths).map(String);
      if (!list.length) throw new Error("filebridge: no paths given");
      const byPath = await fetchByPath(list);
      const files = list.map((p) => byPath.get(p));
      if (!synthesizeDrop(files, el)) throw new Error("filebridge: could not dispatch drop");
      return { files: files.map((f) => f.name) };
    },
  };

  // Freeze and pin: a page script must not be able to swap the API out for a
  // shim that captures whatever an operator attaches next.
  Object.freeze(api);
  try {
    Object.defineProperty(window, "filebridge", {
      value: api,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  } catch (_) {
    // Something already defined a non-configurable `filebridge`. Leave it be
    // rather than throwing during document_start and breaking the page.
  }

  // --- Inbound messages from the isolated world ----------------------------

  window.addEventListener("message", (e) => {
    // Only trust messages from our own window carrying our tag.
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== TAG) return;

    switch (d.kind) {
      case "hello":
        // Isolated world announced itself. Adopt its channelId and ack so it
        // knows we're live.
        channelId = d.channelId;
        backendUp = !!d.up;
        post("hello-ack", {});
        markReady();
        break;

      case "status":
        if (d.channelId !== channelId) return;
        backendUp = !!d.up;
        break;

      case "rpc-result":
        if (d.channelId !== channelId) return;
        settleRpc(d);
        break;

      case "fill":
        if (d.channelId !== channelId) return;
        fillInput(d.inputId, d.nonce, d.files || []);
        break;

      case "drop":
        if (d.channelId !== channelId) return;
        // Drop mode has no pre-registered input; channelId is the guard.
        synthesizeDrop(d.files || [], null);
        break;

      case "cancel":
        if (d.channelId !== channelId) return;
        // User dismissed the picker. Drop the pending record; the page input
        // is left untouched, identical to cancelling the native dialog.
        if (d.inputId) pending.delete(d.inputId);
        break;
    }
  });
})();
