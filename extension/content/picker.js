// botdrop picker: the dialog that replaces the OS file dialog.
// ISOLATED world; loaded before bridge.js, which constructs it.
//
// It lives in a CLOSED shadow root, so page scripts cannot read the paths,
// folders or results it shows, and page CSS cannot match into it. The
// <dialog> is shown with showModal(): it sits in the top layer above any
// z-index the page uses and makes the page inert while open.
//
// Tokens are never typed here. A page can listen to every key pressed on it,
// so unlocking happens in the toolbar popup instead.

// eslint-disable-next-line no-unused-vars
class BotdropPicker {
  /**
   * @param {object} o
   * @param {"input"|"drop"} o.mode
   * @param {string} o.accept the input's accept attribute
   * @param {boolean} o.multiple
   * @param {string} [o.origin] set when the files go to an iframe from another site
   * @param {Array} o.servers from the service worker's state
   * @param {(path: string) => Promise<object>} o.stat
   * @param {() => Promise<boolean>} o.unlock opens the toolbar popup
   * @param {() => void} o.refresh re-scan servers (calls setServers)
   * @param {(entries: Array) => Promise<void>} o.confirm read and deliver the files
   * @param {() => void} o.cancel
   * @param {() => void} o.native close and open the system dialog instead
   */
  constructor(o) {
    this.o = o;
    this.multiple = o.mode === "drop" || o.multiple;
    this.basket = []; // verified entries waiting in multiple mode
    this.current = null; // the verified entry for what is typed now
    this.seq = 0;
    this.busy = false;
    this.build();
    this.setServers(o.servers);
    this.dialog.showModal();
    this.input.focus();
    // While open, pick up a server that gets unlocked in the popup.
    this.poll = setInterval(() => o.refresh(), 1500);
  }

  build() {
    const { mode } = this.o;
    const title = mode === "drop" ? "Drop files onto the page" : this.multiple ? "Attach files" : "Attach a file";
    this.host = document.createElement("botdrop-picker");
    this.host.style.cssText = "all: initial !important; position: fixed !important;";
    const root = this.host.attachShadow({ mode: "closed" });
    root.innerHTML = `
      <style>${PICKER_CSS}</style>
      <dialog aria-labelledby="bd-title">
        <header>
          <span class="mark" aria-hidden="true"></span>
          <h1 id="bd-title">${title}</h1>
          <kbd title="Press Esc to cancel">Esc</kbd>
        </header>
        <p class="from" hidden>Files go to a frame from <b></b></p>
        <input class="path" type="text" spellcheck="false" autocomplete="off" autocapitalize="off"
               aria-label="Path to a file" placeholder="Type a path: /Users/…, ~/…, or relative to a folder below">
        <div class="status" aria-live="polite"></div>
        <ul class="basket" hidden></ul>
        <div class="notice" hidden></div>
        <section class="folders" hidden>
          <h2>Served folders</h2>
          <div class="chips"></div>
        </section>
        <footer>
          ${mode === "input" ? '<button type="button" class="link native">Use the system dialog</button>' : ""}
          <span class="spacer"></span>
          <button type="button" class="cancel">Cancel</button>
          ${this.multiple ? '<button type="button" class="add" disabled>Add</button>' : ""}
          <button type="button" class="primary" disabled>${mode === "drop" ? "Drop" : "Attach"}</button>
        </footer>
      </dialog>`;
    const $ = (s) => root.querySelector(s);
    this.dialog = $("dialog");
    this.input = $(".path");
    this.statusEl = $(".status");
    this.basketEl = $(".basket");
    this.noticeEl = $(".notice");
    this.foldersEl = $(".folders");
    this.chipsEl = $(".chips");
    if (this.o.origin) {
      // The page is one site, the input another: say who receives the files.
      $(".from b").textContent = this.o.origin;
      $(".from").hidden = false;
    }
    this.addBtn = $(".add");
    this.primaryBtn = $(".primary");

    this.input.addEventListener("input", () => this.onType());
    this.input.addEventListener("keydown", (e) => this.onKey(e));
    $(".cancel").addEventListener("click", () => this.o.cancel());
    $(".native")?.addEventListener("click", () => this.o.native());
    this.addBtn?.addEventListener("click", () => this.add());
    this.primaryBtn.addEventListener("click", () => this.submit());
    this.dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      if (!this.busy) this.o.cancel();
    });
    // Clicks on the backdrop land on the <dialog> itself.
    this.dialog.addEventListener("click", (e) => {
      if (e.target !== this.dialog || this.busy) return;
      const r = this.dialog.getBoundingClientRect();
      const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (!inside) this.o.cancel();
    });
    // Keep typing inside the picker from triggering the page's own shortcuts.
    for (const type of ["keydown", "keyup", "keypress", "input", "paste"]) {
      this.dialog.addEventListener(type, (e) => e.stopPropagation());
    }
    (document.body ?? document.documentElement).append(this.host);
  }

  close() {
    clearInterval(this.poll);
    clearTimeout(this.timer);
    this.host.remove();
  }

  // ---- servers -------------------------------------------------------------

  setServers(servers) {
    this.servers = servers;
    const open = servers.filter((s) => s.unlocked);
    const locked = servers.filter((s) => !s.unlocked);

    this.chipsEl.replaceChildren(
      ...open.map((s) => this.chip(s, () => this.useRoot(s))),
      ...locked.map((s) => this.chip(s, () => this.unlock())),
    );
    this.foldersEl.hidden = !servers.length;

    if (!servers.length) {
      this.notice("No folder is being served any more. Start one with", "botdrop --root <folder>");
    } else if (!open.length) {
      this.notice(
        locked.length === 1 ? "This folder is locked. Paste its token in the botdrop toolbar popup." : "These folders are locked. Paste a token in the botdrop toolbar popup.",
        null,
        "Open the popup",
      );
    } else {
      this.noticeEl.hidden = true;
      if (this.lastLocked && this.input.value.trim()) this.onType(); // re-check after an unlock
    }
    this.lastLocked = !open.length;
  }

  chip(server, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = server.unlocked ? "chip" : "chip locked";
    b.title = server.unlocked ? `Start a path in ${server.root}` : `${server.root} is locked`;
    const folder = document.createElement("span");
    folder.className = "folder";
    // RTL + LRM marks: a long root is cut at the start, so the folder name stays visible.
    folder.textContent = `\u200E${server.root}\u200E`;
    const port = document.createElement("span");
    port.className = "port";
    port.textContent = server.unlocked ? `:${server.port}` : "locked";
    b.append(folder, port);
    b.addEventListener("click", onClick);
    return b;
  }

  useRoot(server) {
    this.input.value = server.root.endsWith("/") ? server.root : `${server.root}/`;
    this.input.focus();
    this.onType();
  }

  async unlock() {
    const opened = await this.o.unlock();
    if (!opened) this.notice("Click the botdrop button in the toolbar and paste the token there.");
  }

  notice(text, code, action) {
    this.noticeEl.replaceChildren(text);
    if (code) {
      const c = document.createElement("code");
      c.textContent = code;
      this.noticeEl.append(" ", c);
    }
    if (action) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = action;
      b.addEventListener("click", () => this.unlock());
      this.noticeEl.append(b);
    }
    this.noticeEl.hidden = false;
  }

  // ---- typing and checking -------------------------------------------------

  onType() {
    clearTimeout(this.timer);
    this.current = null;
    this.update();
    const value = this.input.value.trim();
    if (!value) return this.status("");
    const seq = ++this.seq;
    this.timer = setTimeout(() => this.check(value, seq), 200);
  }

  async check(value, seq) {
    let r;
    try {
      r = await this.o.stat(value);
    } catch (err) {
      r = { exists: false, problem: "error", message: err.message };
    }
    if (seq !== this.seq) return; // a newer keystroke won

    if (r.exists && !r.isDir) {
      this.current = r;
      this.status("ok", r.name, humanSize(r.size), this.acceptWarning(r));
      this.where(r);
    } else if (r.exists) {
      this.status("info", "That is a folder. Keep typing to pick a file inside it.");
      this.where(r);
    } else if (r.problem === "locked-root") {
      this.status("warn", "That folder is locked. Unlock it in the botdrop toolbar popup.");
    } else if (r.problem === "outside") {
      this.status("warn", "That path is not inside a served folder.");
    } else if (r.problem === "locked" || r.problem === "none") {
      this.status("warn", "No unlocked folder to read from.");
    } else if (r.problem === "error") {
      this.status("bad", r.message);
    } else {
      this.status("info", "Nothing at this path yet.");
    }
    this.update();
  }

  /** Status line: a state glyph, the main text, and an optional size and note. */
  status(kind, text = "", size = "", note = "") {
    this.statusEl.className = `status ${kind}`;
    this.statusEl.replaceChildren();
    if (!kind) return;
    const main = document.createElement("span");
    main.className = "text";
    main.textContent = text;
    this.statusEl.append(main);
    if (size) {
      const s = document.createElement("span");
      s.className = "size";
      s.textContent = size;
      this.statusEl.append(s);
    }
    if (note) {
      const n = document.createElement("span");
      n.className = "note";
      n.textContent = note;
      this.statusEl.append(n);
    }
  }

  /** Show the resolved path with the served folder highlighted: the bridge it crosses. */
  where(r) {
    const root = r.server?.root ?? "";
    const line = document.createElement("span");
    line.className = "where";
    if (root && r.path.startsWith(root)) {
      const mark = document.createElement("mark");
      mark.textContent = root;
      line.append(mark, r.path.slice(root.length));
    } else {
      line.textContent = r.path;
    }
    this.statusEl.append(line);
  }

  acceptWarning(r) {
    const accept = this.o.accept?.trim();
    if (!accept) return "";
    const name = r.name.toLowerCase();
    const type = (r.type || "").toLowerCase();
    const ok = accept.split(",").some((raw) => {
      const a = raw.trim().toLowerCase();
      if (!a) return false;
      if (a.startsWith(".")) return name.endsWith(a);
      if (a.endsWith("/*")) return type.startsWith(a.slice(0, -1));
      return type === a;
    });
    return ok ? "" : `This page asks for ${accept}`;
  }

  // ---- basket and submit ---------------------------------------------------

  onKey(e) {
    if (e.key !== "Enter" || this.busy) return;
    e.preventDefault();
    if (this.multiple && this.current) this.add();
    else this.submit();
  }

  add() {
    if (!this.current) return;
    if (!this.basket.some((b) => b.path === this.current.path)) this.basket.push(this.current);
    this.input.value = "";
    this.current = null;
    this.status("");
    this.renderBasket();
    this.input.focus();
  }

  renderBasket() {
    this.basketEl.replaceChildren(
      ...this.basket.map((entry, i) => {
        const li = document.createElement("li");
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = entry.name;
        name.title = entry.path;
        const size = document.createElement("span");
        size.className = "size";
        size.textContent = humanSize(entry.size);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "remove";
        remove.setAttribute("aria-label", `Remove ${entry.name}`);
        remove.textContent = "×";
        remove.addEventListener("click", () => {
          this.basket.splice(i, 1);
          this.renderBasket();
          this.input.focus();
        });
        li.append(name, size, remove);
        return li;
      }),
    );
    this.basketEl.hidden = !this.basket.length;
    this.update();
  }

  /** What Attach/Drop would send right now. */
  entries() {
    if (!this.multiple) return this.current ? [this.current] : [];
    const list = [...this.basket];
    if (this.current && !list.some((b) => b.path === this.current.path)) list.push(this.current);
    return list;
  }

  update() {
    const n = this.entries().length;
    if (this.addBtn) this.addBtn.disabled = this.busy || !this.current;
    this.primaryBtn.disabled = this.busy || n === 0;
    const verb = this.o.mode === "drop" ? "Drop" : "Attach";
    this.primaryBtn.textContent = this.multiple && n > 1 ? `${verb} ${n} files` : verb;
  }

  async submit() {
    const entries = this.entries();
    if (!entries.length || this.busy) return;
    this.busy = true;
    this.input.disabled = true;
    this.update();
    this.progress(0, entries.reduce((sum, e) => sum + e.size, 0));
    try {
      await this.o.confirm(entries);
    } catch (err) {
      this.busy = false;
      this.input.disabled = false;
      this.status("bad", err.message);
      this.update();
      this.input.focus();
    }
  }

  progress(loaded, total) {
    const pct = total ? Math.floor((loaded / total) * 100) : 0;
    this.status("busy", `Reading ${humanSize(loaded)} of ${humanSize(total)}`, `${pct}%`);
    this.statusEl.style.setProperty("--progress", `${pct}%`);
  }
}

function humanSize(n) {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

// Page CSS cannot match into the shadow root, but inherited properties still
// flow through the host; `all: initial` on the dialog cuts that off and the
// dialog then declares every inherited property it relies on.
const PICKER_CSS = `
  dialog {
    all: initial;
    --ink: #1f2833; --muted: #5b6776; --faint: #8a95a3; --line: #d9dee5;
    --surface: #ffffff; --field: #f3f5f8; --mark: #f5c400; --mark-soft: #ffe27a;
    --ok: #18794e; --warn: #9a5b00; --bad: #c23a2b;
    --primary: #1f2833; --on-primary: #ffffff; --focus: #1f2833;
    --display: "DIN Alternate", "Avenir Next", system-ui, sans-serif;
    --body: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;

    box-sizing: border-box; display: block; position: fixed; inset: 0; margin: auto;
    width: min(600px, calc(100vw - 32px)); height: fit-content; max-height: calc(100vh - 48px);
    margin-top: max(24px, 12vh); overflow: auto;
    padding: 20px 22px 18px;
    background: var(--surface); color: var(--ink);
    border: 1px solid var(--line); border-radius: 14px;
    box-shadow: 0 24px 60px rgba(17, 24, 33, .28), 0 2px 6px rgba(17, 24, 33, .12);
    font: 400 14px/1.45 var(--body); letter-spacing: normal; text-align: left;
    text-transform: none; white-space: normal; word-spacing: normal; direction: ltr;
    color-scheme: light; -webkit-font-smoothing: antialiased;
    animation: bd-open .14s ease-out;
  }
  @media (prefers-color-scheme: dark) {
    dialog {
      --ink: #e6ebf1; --muted: #9aa6b4; --faint: #6e7a88; --line: #2e3743;
      --surface: #1a2028; --field: #11161c; --mark-soft: #e3b500;
      --ok: #4cc38a; --warn: #e3a33b; --bad: #f0705f;
      --primary: #e6ebf1; --on-primary: #1a2028; --focus: #f5c400;
      color-scheme: dark;
      box-shadow: 0 24px 60px rgba(0, 0, 0, .55);
    }
  }
  dialog::backdrop { background: rgba(17, 24, 33, .42); }
  @keyframes bd-open { from { opacity: 0; transform: translateY(6px) scale(.985); } }
  @media (prefers-reduced-motion: reduce) { dialog { animation: none; } }
  *, *::before, *::after { box-sizing: border-box; }

  header { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
  .mark {
    width: 18px; height: 18px; border-radius: 5px; flex: none;
    background: var(--mark); box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .12);
  }
  h1 { margin: 0; font: 700 17px/1.2 var(--display); letter-spacing: .01em; color: var(--ink); flex: 1; }
  .from { margin: -6px 0 12px 28px; font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
  .from b { font-weight: 600; color: var(--ink); }
  kbd {
    font: 500 11px/1 var(--body); color: var(--muted);
    border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 5px; padding: 3px 6px;
  }

  .path {
    display: block; width: 100%; margin: 0;
    font: 400 16px/1.4 var(--mono); color: var(--ink);
    background: var(--field); border: 1.5px solid var(--line); border-radius: 9px;
    padding: 11px 12px; outline: none;
  }
  .path::placeholder { color: var(--faint); font-family: var(--body); font-size: 14px; }
  .path:focus { border-color: var(--focus); }
  .path:disabled { opacity: .6; }

  .status {
    display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px;
    min-height: 22px; margin: 10px 2px 0; font-size: 13px; color: var(--muted);
  }
  .status:empty { margin-top: 0; min-height: 0; }
  .status .text::before { display: inline-block; width: 1.1em; font-weight: 700; }
  .status.ok .text { color: var(--ok); font: 700 15px/1.3 var(--display); }
  .status.ok .text::before { content: "✓"; }
  .status.info .text::before { content: "○"; color: var(--faint); }
  .status.warn .text { color: var(--warn); }
  .status.warn .text::before { content: "!"; }
  .status.bad .text { color: var(--bad); }
  .status.bad .text::before { content: "✕"; }
  .status .size { font: 700 13px/1.3 var(--display); color: var(--ink); font-variant-numeric: tabular-nums; }
  .status .note { flex-basis: 100%; color: var(--warn); font-size: 12px; }
  .status.busy { position: relative; padding-bottom: 8px; }
  .status.busy::after {
    content: ""; position: absolute; left: 0; bottom: 0; height: 3px; border-radius: 2px;
    width: var(--progress, 0%); background: var(--mark); transition: width .15s linear;
  }
  .where { flex-basis: 100%; font: 12px/1.5 var(--mono); color: var(--muted); word-break: break-all; }
  mark {
    background: var(--mark-soft); color: #1f2833; border-radius: 3px; padding: 0 3px; margin-right: 1px;
    -webkit-box-decoration-break: clone; box-decoration-break: clone;
  }

  .basket { list-style: none; margin: 12px 0 0; padding: 0; border-top: 1px solid var(--line); }
  .basket li { display: flex; align-items: center; gap: 10px; padding: 6px 2px; border-bottom: 1px solid var(--line); }
  .basket .name { flex: 1; font: 13px/1.4 var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .basket .size { font: 700 12px/1 var(--display); color: var(--muted); font-variant-numeric: tabular-nums; }
  .basket .remove {
    font: 16px/1 var(--body); color: var(--muted); background: none; border: 0; padding: 2px 6px;
    border-radius: 5px; cursor: pointer;
  }
  .basket .remove:hover { color: var(--ink); background: var(--field); }

  .notice {
    margin: 14px 0 0; padding: 10px 12px; border-radius: 9px; background: var(--field);
    font-size: 13px; color: var(--ink); display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  }
  .notice code { font: 12px var(--mono); }
  .notice button {
    font: 700 12px/1 var(--display); color: var(--ink); background: var(--surface);
    border: 1px solid var(--line); border-radius: 7px; padding: 7px 10px; cursor: pointer;
  }
  [hidden] { display: none !important; }

  .folders { margin-top: 16px; }
  h2 { margin: 0 0 6px; font: 600 12px/1.3 var(--body); color: var(--muted); }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    display: inline-flex; align-items: baseline; gap: 6px; max-width: 100%;
    font: 12px/1.3 var(--mono); color: var(--ink); text-align: left;
    background: none; border: 1px solid var(--line); border-radius: 7px; padding: 5px 8px; cursor: pointer;
  }
  .chip .folder {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; direction: rtl; text-align: left;
    background: var(--mark-soft); color: #1f2833; border-radius: 3px; padding: 0 3px;
  }
  .chip .port { font: 700 11px/1 var(--display); color: var(--muted); }
  .chip:hover { border-color: var(--muted); }
  .chip.locked .folder { background: none; color: var(--muted); padding: 0; }
  .chip.locked .port::before { content: "🔒 "; }

  footer { display: flex; align-items: center; gap: 8px; margin-top: 18px; }
  .spacer { flex: 1; }
  footer button {
    font: 700 13px/1 var(--display); letter-spacing: .02em;
    padding: 10px 14px; border-radius: 8px; cursor: pointer;
    border: 1px solid var(--line); background: var(--surface); color: var(--ink);
  }
  footer button:hover:not(:disabled) { border-color: var(--muted); }
  footer button.primary { background: var(--primary); border-color: var(--primary); color: var(--on-primary); min-width: 84px; }
  footer button:disabled { opacity: .4; cursor: default; }
  footer button.link {
    font: 400 13px/1 var(--body); letter-spacing: normal; border: 0; padding: 10px 2px; color: var(--muted);
    text-decoration: underline; text-underline-offset: 3px;
  }
  footer button.link:hover { color: var(--ink); }
  button:focus-visible, .chip:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
`;
