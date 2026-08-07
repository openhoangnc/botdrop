// filebridge — ISOLATED world content script (document_start)
//
// Runs in the extension's isolated realm: it CAN use chrome.* (talk to the
// service worker) and shares the page's DOM (so it can render UI), but its JS
// objects live in a different realm from the page. That realm boundary is why
// it never touches input.files itself — it hands raw bytes to the MAIN world,
// which does the assignment with page-realm objects.
//
// Duties:
//   1. Bridge: relay backend *availability* + file bytes between SW and MAIN.
//   2. Modal: a path picker rendered in an OPEN shadow root, fully isolated
//      from page CSS. It also carries the token field (saved to the extension's
//      storage). The user types a full file path; it is verified against the
//      backend's /stat (exists? / is-a-file?) before it can be attached — there
//      is no directory browsing.
//   3. Trigger drop-mode via an in-page keyboard shortcut (Phase 5).
//   4. Serve the window.filebridge RPCs for MAIN, including the unlock that
//      gates them.
//
// The shadow root is OPEN (it was closed until 0.2.0). Closed only hides
// `.shadowRoot` from scripts; it contributes nothing to the CSS isolation that
// matters here — `:host { all: initial }` plus the re-declared inheritables do
// all of that, and they work identically either way. Closed did, however, make
// the modal invisible to anything driving the page programmatically, which
// forced screenshot-and-click automation. Open costs no isolation and makes
// the picker scriptable, so: open, with stable ids to aim at.

(() => {
  "use strict";

  const TAG = "__filebridge__";
  const channelId = randId(); // shared with MAIN via the hello handshake

  // up = backend available (port open). authed = token accepted. root known
  // only when authed. Interception is gated on `up`; the token is entered here.
  // automation = the daemon was started with --automation, which is what makes
  // the window.filebridge API usable at all.
  let status = { up: false, authed: false, automation: false, root: null, error: null };
  let modal = null;

  // Per-DOCUMENT unlock for the automation API. Deliberately not persisted:
  // every page load must present the token again, so a stale tab cannot keep
  // read access to --root after the operator has moved on.
  let unlocked = false;

  function randId() {
    const a = new Uint8Array(16);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function toMain(kind, extra) {
    window.postMessage(Object.assign({ source: TAG, channelId, kind }, extra), "*");
  }

  function sw(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(resp || { ok: false, error: "no response" });
        });
      } catch (err) {
        resolve({ ok: false, error: String((err && err.message) || err) });
      }
    });
  }

  function getToken() {
    return new Promise((r) => chrome.storage.local.get(["token"], (x) => r((x && x.token) || "")));
  }
  function setToken(t) {
    return new Promise((r) => chrome.storage.local.set({ token: t }, r));
  }

  // --- Status bridging ------------------------------------------------------

  async function refreshStatus(force) {
    const resp = await sw({ type: force ? "ping" : "getStatus" });
    status = {
      up: !!resp.up,
      authed: !!resp.authed,
      automation: !!resp.automation,
      root: resp.root || null,
      error: resp.error || null,
    };
    toMain("status", { up: status.up });
    if (modal) modal.applyStatus(status);
    return status;
  }

  toMain("hello", { up: false });
  refreshStatus(true);

  // Content-script-driven 30s cadence (reliable, page-lived) + re-check on
  // becoming visible again.
  setInterval(() => refreshStatus(true), 30000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshStatus(true);
  });

  // --- Inbound from MAIN ----------------------------------------------------

  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== TAG || d.channelId !== channelId) return;
    if (d.kind === "open") {
      openModal({ mode: "input", inputId: d.inputId, nonce: d.nonce, accept: d.accept || "", multiple: !!d.multiple });
    } else if (d.kind === "rpc") {
      handleRpc(d);
    }
  });

  // --- Automation RPC (window.filebridge) ----------------------------------
  //
  // MAIN can't touch chrome.*, so every API call lands here. Two gates before
  // anything reads a file: the daemon must advertise --automation, and this
  // document must have presented the token. `status` and `unlock` are exempt —
  // they are how a caller discovers and passes those gates.

  async function handleRpc(d) {
    const reply = (ok, payload) =>
      toMain("rpc-result", Object.assign({ id: d.id, ok }, ok ? { result: payload } : { error: payload }));
    try {
      reply(true, await dispatchRpc(d.method, d.args || {}));
    } catch (err) {
      reply(false, String((err && err.message) || err));
    }
  }

  async function dispatchRpc(method, args) {
    if (method === "status") {
      const st = await refreshStatus(true);
      return {
        up: st.up,
        authed: st.authed,
        automation: st.automation,
        unlocked,
        root: st.root,
        error: st.error,
      };
    }

    if (method === "unlock") {
      const st = await refreshStatus(true);
      if (!st.up) throw new Error("filebridge: daemon is not running on 127.0.0.1:8765");
      // Deliberately NOT gated on st.automation here. That field is only
      // readable once the extension is already authed, so checking it would
      // refuse exactly the cases unlock exists for — a fresh profile with no
      // token, or a stored token left over from a previous daemon. The SW's
      // unlockWithToken re-reads /health with the candidate and raises the
      // automation error itself, which is both correct and better-informed.
      //
      // Verifying against the daemon (rather than against a locally-stored
      // token) means unlock() also PROVISIONS: a fresh browser profile needs no
      // trip through the modal's token field. Wrong guesses are throttled by
      // the daemon's own limiter, which is what keeps 6 digits sufficient.
      const resp = await sw({ type: "unlock", token: args.token || "" });
      if (!resp || !resp.ok) throw new Error((resp && resp.error) || "filebridge: unlock failed");
      unlocked = true;
      await refreshStatus(true);
      return { unlocked: true, root: resp.root || null };
    }

    requireUnlocked();

    switch (method) {
      case "stat": {
        const r = await sw({ type: "stat", path: args.path || "" });
        if (!r || !r.ok) throw new Error((r && r.error) || "stat failed");
        return { exists: !!r.exists, isDir: !!r.isDir, name: r.name || "", size: r.size || 0 };
      }
      case "list": {
        const r = await sw({ type: "list", path: args.path || "", glob: args.glob || "" });
        if (!r || !r.ok) throw new Error((r && r.error) || "list failed");
        return { dir: r.dir, entries: r.entries || [], truncated: !!r.truncated };
      }
      case "fetchFiles": {
        const paths = Array.isArray(args.paths) ? args.paths : [];
        if (!paths.length) throw new Error("filebridge: no paths given");
        const r = await sw({ type: "fetchFiles", paths });
        if (!r || !r.ok) throw new Error((r && r.error) || "could not read files");
        // Decode here, in this realm, then hand ArrayBuffers to MAIN — structured
        // clone preserves them, and MAIN needs page-realm binaries anyway.
        // Carry `path` through so MAIN can correlate by identity instead of by
        // array position — dedup upstream means the two orders are equal today,
        // but a silent mismatch here would attach the WRONG file, which is the
        // kind of bug nobody notices until it is published.
        return {
          files: r.files.map((f) => ({
            path: f.path,
            name: f.name,
            type: f.type,
            buffer: base64ToArrayBuffer(f.b64),
          })),
        };
      }
      default:
        throw new Error(`filebridge: unknown method ${method}`);
    }
  }

  // Unlock is checked FIRST because it is the actionable step, and because a
  // successful unlock already proves automation was on — so "locked" is never
  // the wrong advice, whereas "automation is disabled" can be (status.automation
  // reads false whenever the extension simply isn't authed yet).
  function requireUnlocked() {
    if (!unlocked) {
      throw new Error('filebridge: locked — call await window.filebridge.unlock("<token>") first');
    }
    if (!status.automation) {
      throw new Error("filebridge: automation is disabled — restart the daemon with --automation");
    }
  }

  // --- Phase 5 trigger: keyboard shortcut for drop-only sites ---------------
  // Ctrl+Shift+F (Cmd+Shift+F on macOS). Needs the daemon reachable.
  window.addEventListener(
    "keydown",
    (e) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.shiftKey && (e.key === "F" || e.key === "f")) {
        if (!status.up) return;
        if (modal) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        openModal({ mode: "drop", accept: "", multiple: true });
      }
    },
    true
  );

  // =========================================================================
  // Modal
  // =========================================================================

  async function openModal(opts) {
    if (modal) modal.destroy();
    const token = await getToken();
    modal = new PickerModal(opts, {
      status,
      token,
      stat: (path) => sw({ type: "stat", path }),
      onToken: async (t) => {
        await setToken(t);
        return refreshStatus(true); // SW reloads config per message
      },
      onConfirm: async (paths) => {
        const resp = await modal.withBusy(() => sw({ type: "fetchFiles", paths }));
        if (!resp || !resp.ok) {
          modal.showError(resp && resp.error ? resp.error : "failed to read files");
          return;
        }
        // Decode base64 -> ArrayBuffer in THIS realm, then structured-clone to
        // MAIN, which preserves the binary intact.
        const files = resp.files.map((f) => ({ name: f.name, type: f.type, buffer: base64ToArrayBuffer(f.b64) }));
        if (opts.mode === "input") toMain("fill", { inputId: opts.inputId, nonce: opts.nonce, files });
        else toMain("drop", { files });
        modal.destroy();
        modal = null;
      },
      onCancel: () => {
        if (opts.mode === "input") toMain("cancel", { inputId: opts.inputId });
        if (modal) modal.destroy();
        modal = null;
      },
    });
  }

  function base64ToArrayBuffer(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  }

  // The stylesheet is fully self-contained. Two layers of page-CSS isolation:
  //   (1) The modal lives in a CLOSED shadow root, so page selectors cannot
  //       match anything inside it.
  //   (2) `:host { all: initial }` cuts CSS *inheritance* at the boundary, and
  //       `.backdrop` then re-declares every inheritable typographic property
  //       explicitly, so descendants inherit from the modal — never from the
  //       page's host context. All colors come from local CSS variables.
  const STYLE = `
    :host { all: initial; }
    :host {
      --fb-font: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      --fb-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --fb-bg: #ffffff; --fb-fg: #1f2328; --fb-muted: #656d76;
      --fb-border: #d0d7de; --fb-hover: #f3f4f6; --fb-accent: #1f6feb;
      --fb-accent-fg: #ffffff; --fb-danger: #cf222e; --fb-ok: #1a7f37;
      --fb-input-bg: #ffffff; --fb-chip: #eef1f4; --fb-scrim: rgba(15,17,21,0.45);
      --fb-shadow: rgba(0,0,0,0.35);
    }
    @media (prefers-color-scheme: dark) {
      :host {
        --fb-bg: #1b1f24; --fb-fg: #e6edf3; --fb-muted: #9198a1;
        --fb-border: #3d444d; --fb-hover: #2a2f37; --fb-accent: #4493f8;
        --fb-accent-fg: #0b1220; --fb-danger: #ff7b72; --fb-ok: #3fb950;
        --fb-input-bg: #0d1117; --fb-chip: #2a2f37; --fb-scrim: rgba(1,4,9,0.6);
        --fb-shadow: rgba(0,0,0,0.6);
      }
    }
    .backdrop {
      position: fixed; inset: 0; z-index: 2147483647;
      display: flex; align-items: flex-start; justify-content: center;
      background: var(--fb-scrim);
      /* Re-declare EVERY inheritable text property so nothing leaks from the
         page through the host. Descendants inherit these, not page values. */
      font-family: var(--fb-font);
      font-size: 14px; font-weight: 400; font-style: normal;
      line-height: 1.45; letter-spacing: normal; word-spacing: normal;
      text-align: left; text-transform: none; text-indent: 0;
      text-shadow: none; white-space: normal; color: var(--fb-fg);
      direction: ltr; -webkit-font-smoothing: antialiased;
    }
    .backdrop, .backdrop * { box-sizing: border-box; }
    .panel {
      margin-top: 11vh; width: 580px; max-width: 92vw;
      background: var(--fb-bg); color: var(--fb-fg);
      border: 1px solid var(--fb-border); border-radius: 12px;
      box-shadow: 0 16px 48px var(--fb-shadow); overflow: hidden;
    }
    .head { padding: 14px 16px 10px; border-bottom: 1px solid var(--fb-border); }
    .title { font-size: 13px; font-weight: 600; letter-spacing: .01em; color: var(--fb-fg); }
    .tokrow { display: flex; align-items: center; gap: 8px; margin-top: 10px; }
    .tokrow input {
      flex: 1; font-family: var(--fb-mono); font-size: 12px; color: var(--fb-fg);
      background: var(--fb-input-bg); border: 1px solid var(--fb-border);
      border-radius: 8px; padding: 7px 9px; outline: none;
    }
    .tokrow input:focus { border-color: var(--fb-accent); }
    .tokstate { font-size: 11px; white-space: nowrap; color: var(--fb-muted); }
    .tokstate.ok { color: var(--fb-ok); }
    .tokstate.bad { color: var(--fb-danger); }
    .root { font-size: 12px; color: var(--fb-muted); margin-top: 8px; word-break: break-all; font-family: var(--fb-mono); }
    .body { padding: 12px 16px 4px; }
    .path {
      width: 100%; font-family: var(--fb-mono); font-size: 13px; color: var(--fb-fg);
      background: var(--fb-input-bg); border: 1px solid var(--fb-border);
      border-radius: 8px; padding: 9px 10px; outline: none;
    }
    .path:focus { border-color: var(--fb-accent); }
    .hint { font-size: 11px; color: var(--fb-muted); margin: 6px 2px 0; }
    .vstate { font-size: 12px; margin: 8px 2px 2px; min-height: 16px; font-family: var(--fb-mono); color: var(--fb-muted); }
    .vstate.ok { color: var(--fb-ok); }
    .vstate.bad { color: var(--fb-danger); }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .chip {
      display: inline-flex; align-items: center; gap: 6px; font-size: 12px;
      background: var(--fb-chip); color: var(--fb-fg); border-radius: 999px; padding: 3px 6px 3px 9px;
      font-family: var(--fb-mono);
    }
    .chip button { border: none; background: transparent; color: var(--fb-muted); cursor: pointer; font-size: 12px; padding: 0 2px; font-family: var(--fb-font); }
    .foot { display: flex; align-items: center; gap: 8px; padding: 12px 16px; border-top: 1px solid var(--fb-border); }
    .foot .spacer { flex: 1; }
    .err { color: var(--fb-danger); font-size: 12px; }
    .busy { color: var(--fb-muted); font-size: 12px; }
    button.act {
      font-family: var(--fb-font); font-size: 13px; font-weight: 500;
      padding: 7px 14px; border-radius: 8px; cursor: pointer;
      border: 1px solid var(--fb-border); background: var(--fb-bg); color: var(--fb-fg);
    }
    button.act:hover { background: var(--fb-hover); }
    button.primary { background: var(--fb-accent); border-color: var(--fb-accent); color: var(--fb-accent-fg); }
    button.primary:hover { background: var(--fb-accent); filter: brightness(1.05); }
    button.primary:disabled { opacity: .5; cursor: default; filter: none; }
  `;

  class PickerModal {
    constructor(opts, api) {
      this.opts = opts;
      this.api = api;
      this.selected = [];       // multiple-mode: paths already verified + added
      this.verifiedPath = null; // the current input, iff it verified as a file
      this.tokenTimer = null;
      this.verifyTimer = null;
      this.verifySeq = 0;       // guards against out-of-order /stat responses
      this.build();
      this.applyStatus(api.status, api.token);
    }

    build() {
      // Host + OPEN shadow root, with a stable id. Open so that a script can
      // reach the fields (document.getElementById("filebridge-modal")
      // .shadowRoot.querySelector('[data-fb="path"]')) instead of having to aim
      // clicks at screen coordinates; see the note at the top of this file for
      // why that costs no CSS isolation.
      this.host = document.createElement("div");
      this.host.id = "filebridge-modal";
      this.host.style.cssText = "all: initial;";
      const shadow = this.host.attachShadow({ mode: "open" });
      this.shadow = shadow;
      (document.body || document.documentElement).appendChild(this.host);

      const hint = this.opts.mode === "drop"
        ? "Drop mode: type a full file path; verified files are dropped onto the element under your cursor."
        : this.opts.multiple
        ? "Type a full file path and press Enter to add it. Repeat, then Attach."
        : "Type the full path to one file.";

      const addBtn = this.opts.multiple
        ? `<button class="act" id="add" data-fb="add" disabled>Add</button>`
        : "";

      shadow.innerHTML = `
        <style>${STYLE}</style>
        <div class="backdrop" data-fb="backdrop">
          <div class="panel" role="dialog" aria-label="filebridge file picker" data-fb="panel">
            <div class="head">
              <div class="title">filebridge — attach a local file</div>
              <div class="tokrow">
                <input id="token" data-fb="token" type="text" placeholder="token, e.g. 123-456" autocomplete="off" spellcheck="false" />
                <span class="tokstate" id="tokstate" data-fb="tokstate"></span>
              </div>
              <div class="root" id="root" data-fb="root"></div>
            </div>
            <div class="body">
              <input id="path" data-fb="path" class="path" type="text" placeholder="/full/path/to/file" autocomplete="off" spellcheck="false" />
              <div class="hint">${hint}</div>
              <div class="vstate" id="vstate" data-fb="vstate"></div>
              <div class="chips" id="chips" data-fb="chips"></div>
            </div>
            <div class="foot">
              <span class="err" id="err" data-fb="err"></span>
              <span class="busy" id="busy" data-fb="busy"></span>
              <span class="spacer"></span>
              <button class="act" id="cancel" data-fb="cancel">Cancel</button>
              ${addBtn}
              <button class="act primary" id="ok" data-fb="attach" disabled>Attach</button>
            </div>
          </div>
        </div>`;

      this.backdrop = shadow.querySelector(".backdrop");
      this.rootEl = shadow.getElementById("root");
      this.tokenEl = shadow.getElementById("token");
      this.tokStateEl = shadow.getElementById("tokstate");
      this.pathEl = shadow.getElementById("path");
      this.vstateEl = shadow.getElementById("vstate");
      this.chipsEl = shadow.getElementById("chips");
      this.errEl = shadow.getElementById("err");
      this.busyEl = shadow.getElementById("busy");
      this.okEl = shadow.getElementById("ok");
      this.addEl = shadow.getElementById("add"); // null unless multiple
      this.cancelEl = shadow.getElementById("cancel");

      this.backdrop.addEventListener("mousedown", (e) => {
        if (e.target === this.backdrop) this.api.onCancel();
      });

      // Clicking dead space inside the panel used to move focus to <body>, so
      // the next keystrokes went to the PAGE instead of the path field and
      // silently vanished — the modal just sat there looking empty. Anything
      // that isn't itself a control now bounces focus back to the path input.
      // (preventDefault on mousedown stops the blur before it happens, which is
      // what makes this reliable rather than a race with the browser.)
      this.panel = shadow.querySelector(".panel");
      this.panel.addEventListener("mousedown", (e) => {
        const t = e.target;
        if (t instanceof HTMLInputElement || t instanceof HTMLButtonElement) return;
        e.preventDefault();
        this.focusPath();
      });
      this.cancelEl.addEventListener("click", () => this.api.onCancel());
      this.okEl.addEventListener("click", () => this.confirm());
      if (this.addEl) this.addEl.addEventListener("click", () => this.addCurrent());
      this.pathEl.addEventListener("input", () => this.onType());
      this.pathEl.addEventListener("keydown", (e) => this.onKey(e));
      this.tokenEl.addEventListener("input", () => this.onTokenType());
      // Esc anywhere in the modal cancels.
      this.backdrop.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { e.preventDefault(); this.api.onCancel(); }
      });
    }

    // Reflect current backend status into the UI.
    applyStatus(st, tokenValue) {
      if (typeof tokenValue === "string" && this.tokenEl.value === "") this.tokenEl.value = tokenValue;
      const root = st ? st.root : null;
      if (!st || !st.up) {
        this.rootEl.textContent = "backend not reachable on 127.0.0.1:8765";
        this.tokStateEl.textContent = "daemon down";
        this.tokStateEl.className = "tokstate bad";
        return;
      }
      if (st.authed) {
        this.rootEl.textContent = "root: " + (root || "");
        this.tokStateEl.textContent = "✓ connected";
        this.tokStateEl.className = "tokstate ok";
        // Focus the (deliberately empty) path field once connected — no
        // pre-filled path, no browsing: the user types the full path.
        if (!this._primed) {
          this._primed = true;
          this.focusPath();
        }
      } else {
        this.rootEl.textContent = "running — token required";
        this.tokStateEl.textContent = "enter token";
        this.tokStateEl.className = "tokstate";
        setTimeout(() => this.tokenEl.focus(), 0);
      }
    }

    onTokenType() {
      clearTimeout(this.tokenTimer);
      const val = this.tokenEl.value.trim();
      this.tokStateEl.textContent = "checking…";
      this.tokStateEl.className = "tokstate";
      this.tokenTimer = setTimeout(async () => {
        const st = await this.api.onToken(val);
        // applyStatus is also called via refreshStatus->modal.applyStatus, but
        // call directly to be safe against races.
        this.applyStatus(st, val);
      }, 450);
    }

    // Debounced verification: every keystroke re-checks the typed path against
    // the backend's /stat. verifiedPath is set only when the path resolves to
    // an existing regular file (never a directory or a missing path).
    onType() {
      clearTimeout(this.verifyTimer);
      const val = this.pathEl.value.trim();
      this.verifiedPath = null;
      this.updateOk();
      if (!val) { this.setVerify("", ""); return; }
      this.setVerify("checking…", "");
      const seq = ++this.verifySeq;
      this.verifyTimer = setTimeout(() => this.verifyNow(val, seq), 300);
    }

    async verifyNow(val, seq) {
      const resp = await this.api.stat(val);
      if (seq !== this.verifySeq) return; // a newer keystroke superseded this one
      if (!resp || !resp.ok) {
        this.setVerify(resp && resp.error ? resp.error : "cannot check path", "bad");
        return;
      }
      if (!resp.exists) { this.setVerify("✗ no such file", "bad"); return; }
      if (resp.isDir) { this.setVerify("✗ that's a directory, not a file", "bad"); return; }
      this.verifiedPath = val;
      this.setVerify("✓ file found · " + humanSize(resp.size || 0), "ok");
      this.updateOk();
    }

    // Focus the path field and put the caret at the end. Called on open and
    // whenever a stray click would otherwise have dropped focus; safe to call
    // when it is already focused.
    focusPath() {
      if (!this.pathEl) return;
      setTimeout(() => {
        if (!this.pathEl) return;
        this.pathEl.focus();
        const n = this.pathEl.value.length;
        try {
          this.pathEl.setSelectionRange(n, n);
        } catch (_) {
          // setSelectionRange throws on some input types; focus alone is fine.
        }
      }, 0);
    }

    setVerify(text, cls) {
      this.vstateEl.textContent = text;
      this.vstateEl.className = "vstate" + (cls ? " " + cls : "");
    }

    // Multiple-mode: commit the currently-verified path as a chip and reset the
    // field for the next entry.
    addCurrent() {
      if (!this.verifiedPath) return;
      if (!this.selected.includes(this.verifiedPath)) this.selected.push(this.verifiedPath);
      this.renderChips();
      this.pathEl.value = "";
      this.verifiedPath = null;
      this.setVerify("", "");
      this.updateOk();
      this.pathEl.focus();
    }

    renderChips() {
      this.chipsEl.innerHTML = "";
      if (!this.opts.multiple) return;
      this.selected.forEach((p, i) => {
        const chip = document.createElement("span");
        chip.className = "chip";
        const label = document.createElement("span");
        label.textContent = p;
        const x = document.createElement("button");
        x.textContent = "✕";
        x.addEventListener("click", () => { this.selected.splice(i, 1); this.renderChips(); this.updateOk(); });
        chip.appendChild(label);
        chip.appendChild(x);
        this.chipsEl.appendChild(chip);
      });
      this.updateOk();
    }

    updateOk() {
      if (this.addEl) this.addEl.disabled = !this.verifiedPath;
      const ok = this.opts.multiple ? this.selected.length > 0 : !!this.verifiedPath;
      this.okEl.disabled = !ok;
    }

    onKey(e) {
      if (e.key === "Escape") { e.preventDefault(); this.api.onCancel(); }
      else if (e.key === "Enter") {
        e.preventDefault();
        if (this.opts.multiple) {
          if (this.verifiedPath) this.addCurrent();
          else if (this.selected.length) this.confirm();
        } else if (this.verifiedPath) {
          this.confirm();
        }
      }
    }

    confirm() {
      if (this.opts.multiple) {
        if (!this.selected.length) return;
        this.api.onConfirm(this.selected.slice());
      } else {
        if (!this.verifiedPath) return;
        this.api.onConfirm([this.verifiedPath]);
      }
    }

    async withBusy(fn) {
      this.busyEl.textContent = "reading…";
      this.okEl.disabled = true;
      try { return await fn(); }
      finally { this.busyEl.textContent = ""; this.updateOk(); }
    }

    showError(msg) { this.errEl.textContent = msg; this.updateOk(); }

    destroy() {
      if (this.host && this.host.parentNode) this.host.parentNode.removeChild(this.host);
      this.host = null;
    }
  }

  function humanSize(n) {
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
    return (n / 1024 / 1024 / 1024).toFixed(1) + " GB";
  }
})();
