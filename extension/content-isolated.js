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
//   2. Modal: a path picker rendered in a CLOSED shadow root, fully isolated
//      from page CSS. It also carries the token field (saved to the extension's
//      storage). Autocomplete is driven by the backend's /list.
//   3. Trigger drop-mode via an in-page keyboard shortcut (Phase 5).

(() => {
  "use strict";

  const TAG = "__filebridge__";
  const channelId = randId(); // shared with MAIN via the hello handshake

  // up = backend available (port open). authed = token accepted. root known
  // only when authed. Interception is gated on `up`; the token is entered here.
  let status = { up: false, authed: false, root: null, error: null };
  let modal = null;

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
    }
  });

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
      list: (dir) => sw({ type: "list", dir }),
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

  // --- accept matching ------------------------------------------------------

  const EXT_MIME = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp",
    pdf: "application/pdf", txt: "text/plain", csv: "text/csv",
    json: "application/json", md: "text/markdown", html: "text/html",
    mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
    mp3: "audio/mpeg", wav: "audio/wav", zip: "application/zip",
  };

  function parseAccept(accept) {
    return (accept || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  }

  function acceptMatchesFile(name, tokens) {
    if (!tokens.length) return true;
    const dot = name.lastIndexOf(".");
    const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
    const mime = EXT_MIME[ext] || "";
    for (const tok of tokens) {
      if (tok.startsWith(".")) {
        if (ext && "." + ext === tok) return true;
      } else if (tok.endsWith("/*")) {
        if (mime && mime.startsWith(tok.slice(0, -1))) return true;
      } else if (tok.includes("/")) {
        if (mime === tok) return true;
      }
    }
    return false;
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
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .chip {
      display: inline-flex; align-items: center; gap: 6px; font-size: 12px;
      background: var(--fb-chip); color: var(--fb-fg); border-radius: 999px; padding: 3px 6px 3px 9px;
      font-family: var(--fb-mono);
    }
    .chip button { border: none; background: transparent; color: var(--fb-muted); cursor: pointer; font-size: 12px; padding: 0 2px; font-family: var(--fb-font); }
    .list {
      margin-top: 8px; max-height: 260px; overflow-y: auto;
      border: 1px solid var(--fb-border); border-radius: 8px;
    }
    .entry { display: flex; align-items: center; gap: 8px; padding: 7px 10px; font-size: 13px; cursor: pointer; color: var(--fb-fg); }
    .entry.hl, .entry:hover { background: var(--fb-hover); }
    .entry .ic { width: 16px; text-align: center; }
    .entry .nm { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--fb-mono); }
    .entry .meta { font-size: 11px; color: var(--fb-muted); font-family: var(--fb-mono); }
    .empty { padding: 12px 10px; font-size: 12px; color: var(--fb-muted); }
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
      this.acceptTokens = parseAccept(opts.accept);
      this.selected = [];
      this.entries = [];
      this.visible = [];
      this.highlight = -1;
      this.currentDir = "";
      this.leafPrefix = "";
      this.tokenTimer = null;
      this.build();
      this.applyStatus(api.status, api.token);
    }

    build() {
      // Host + CLOSED shadow root. mode:"closed" also hides the root from page
      // scripts (element.shadowRoot returns null to them).
      this.host = document.createElement("div");
      this.host.style.cssText = "all: initial;";
      const shadow = this.host.attachShadow({ mode: "closed" });
      this.shadow = shadow;
      (document.body || document.documentElement).appendChild(this.host);

      const multipleHint = this.opts.mode === "drop"
        ? "Drop mode: file(s) will be dropped onto the element under your cursor."
        : this.opts.multiple
        ? "Multiple allowed — add several files, then Attach."
        : "Pick one file.";

      shadow.innerHTML = `
        <style>${STYLE}</style>
        <div class="backdrop">
          <div class="panel" role="dialog" aria-label="filebridge file picker">
            <div class="head">
              <div class="title">filebridge — attach a local file</div>
              <div class="tokrow">
                <input id="token" type="text" placeholder="token, e.g. 123-456" autocomplete="off" spellcheck="false" />
                <span class="tokstate" id="tokstate"></span>
              </div>
              <div class="root" id="root"></div>
            </div>
            <div class="body">
              <input id="path" class="path" type="text" placeholder="/full/path/to/file" autocomplete="off" spellcheck="false" />
              <div class="hint">${multipleHint}</div>
              <div class="chips" id="chips"></div>
              <div class="list" id="list"></div>
            </div>
            <div class="foot">
              <span class="err" id="err"></span>
              <span class="busy" id="busy"></span>
              <span class="spacer"></span>
              <button class="act" id="cancel">Cancel</button>
              <button class="act primary" id="ok" disabled>Attach</button>
            </div>
          </div>
        </div>`;

      this.backdrop = shadow.querySelector(".backdrop");
      this.rootEl = shadow.getElementById("root");
      this.tokenEl = shadow.getElementById("token");
      this.tokStateEl = shadow.getElementById("tokstate");
      this.pathEl = shadow.getElementById("path");
      this.listEl = shadow.getElementById("list");
      this.chipsEl = shadow.getElementById("chips");
      this.errEl = shadow.getElementById("err");
      this.busyEl = shadow.getElementById("busy");
      this.okEl = shadow.getElementById("ok");
      this.cancelEl = shadow.getElementById("cancel");

      this.backdrop.addEventListener("mousedown", (e) => {
        if (e.target === this.backdrop) this.api.onCancel();
      });
      this.cancelEl.addEventListener("click", () => this.api.onCancel());
      this.okEl.addEventListener("click", () => this.confirm());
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
        // Prime the path with the root once we know it.
        if (!this._primed) {
          this._primed = true;
          this.currentDir = root || "";
          this.pathEl.value = root ? root + "/" : "";
          this.leafPrefix = "";
          this.refreshList(this.currentDir);
          setTimeout(() => this.pathEl.focus(), 0);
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

    splitPath(val) {
      const idx = val.lastIndexOf("/");
      if (idx < 0) return { dir: "", prefix: val };
      return { dir: val.slice(0, idx), prefix: val.slice(idx + 1) };
    }

    async onType() {
      const { dir, prefix } = this.splitPath(this.pathEl.value);
      this.leafPrefix = prefix;
      if (dir !== this.currentDir) {
        this.currentDir = dir;
        await this.refreshList(dir);
      } else {
        this.renderList();
      }
      this.updateOk();
    }

    async refreshList(dir) {
      this.errEl.textContent = "";
      const resp = await this.api.list(dir);
      if (!resp || !resp.ok) {
        this.entries = [];
        this.errEl.textContent = resp && resp.error ? resp.error : "cannot list directory";
      } else {
        this.entries = resp.entries || [];
      }
      this.highlight = -1;
      this.renderList();
    }

    filteredEntries() {
      const prefix = (this.leafPrefix || "").toLowerCase();
      return this.entries
        .filter((e) => e.name.toLowerCase().startsWith(prefix))
        .filter((e) => e.isDir || acceptMatchesFile(e.name, this.acceptTokens))
        .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    }

    renderList() {
      const items = this.filteredEntries();
      this.visible = items;
      if (!items.length) {
        this.listEl.innerHTML = `<div class="empty">no matching entries</div>`;
        return;
      }
      this.listEl.innerHTML = "";
      items.forEach((e, i) => {
        const row = document.createElement("div");
        row.className = "entry" + (i === this.highlight ? " hl" : "");
        row.innerHTML = `<span class="ic">${e.isDir ? "📁" : "📄"}</span><span class="nm"></span><span class="meta">${e.isDir ? "" : humanSize(e.size)}</span>`;
        row.querySelector(".nm").textContent = e.name;
        row.addEventListener("mouseenter", () => { this.highlight = i; this.paintHighlight(); });
        row.addEventListener("click", () => this.choose(e));
        this.listEl.appendChild(row);
      });
    }

    paintHighlight() {
      const rows = this.listEl.querySelectorAll(".entry");
      rows.forEach((r, i) => r.classList.toggle("hl", i === this.highlight));
      const el = rows[this.highlight];
      if (el) el.scrollIntoView({ block: "nearest" });
    }

    joinDir(name) {
      return this.currentDir ? this.currentDir + "/" + name : name;
    }

    choose(entry) {
      const full = this.joinDir(entry.name);
      if (entry.isDir) {
        this.pathEl.value = full + "/";
        this.onType();
        this.pathEl.focus();
        return;
      }
      if (this.opts.multiple) {
        if (!this.selected.includes(full)) this.selected.push(full);
        this.renderChips();
        this.pathEl.value = this.currentDir ? this.currentDir + "/" : "";
        this.onType();
        this.pathEl.focus();
      } else {
        this.selected = [full];
        this.confirm();
      }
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

    currentTypedFile() {
      const { prefix } = this.splitPath(this.pathEl.value);
      const match = this.entries.find((e) => !e.isDir && e.name === prefix);
      return match ? this.joinDir(match.name) : null;
    }

    updateOk() {
      let ok;
      if (this.opts.multiple) ok = this.selected.length > 0;
      else ok = !!this.currentTypedFile() || this.selected.length === 1;
      this.okEl.disabled = !ok;
    }

    onKey(e) {
      const items = this.visible || [];
      if (e.key === "Escape") { e.preventDefault(); this.api.onCancel(); }
      else if (e.key === "ArrowDown") { e.preventDefault(); this.highlight = Math.min(items.length - 1, this.highlight + 1); this.paintHighlight(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); this.highlight = Math.max(0, this.highlight - 1); this.paintHighlight(); }
      else if (e.key === "Enter") {
        e.preventDefault();
        if (this.highlight >= 0 && items[this.highlight]) this.choose(items[this.highlight]);
        else {
          const typed = this.currentTypedFile();
          if (typed) {
            if (this.opts.multiple) { if (!this.selected.includes(typed)) this.selected.push(typed); this.renderChips(); }
            else { this.selected = [typed]; this.confirm(); }
          } else if (this.opts.multiple && this.selected.length) this.confirm();
        }
      }
    }

    confirm() {
      if (this.opts.multiple) { if (!this.selected.length) return; }
      else {
        const typed = this.currentTypedFile();
        if (typed && !this.selected.length) this.selected = [typed];
        if (!this.selected.length) return;
      }
      this.api.onConfirm(this.selected.slice());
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
