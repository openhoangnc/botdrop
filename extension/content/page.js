// botdrop page script: MAIN world, document_start.
//
// Runs in the page's own JS realm, which is why it does the parts that need
// page objects: replacing the file picker on <input type=file>, building
// page-realm File/DataTransfer objects (frameworks reject foreign ones), and
// defining window.botdrop.
//
// It cannot use chrome.*. Everything else goes through bridge.js (ISOLATED
// world) over a private MessageChannel: bridge.js posts one port at
// document_start, this script's listener is registered first and takes it
// with stopImmediatePropagation, so page scripts never see the port and
// cannot read or forge channel traffic.
//
// Fallback guarantee: until bridge.js says a botdrop server is running
// (and interception is on), every patch passes straight through to the
// native picker.

(() => {
  "use strict";

  const VERSION = "0.4.0";
  const CONNECT = "botdrop:connect";

  // Capture what we call later, before page scripts can replace it.
  const InputProto = HTMLInputElement.prototype;
  const nativeClick = InputProto.click;
  const nativeShowPicker = InputProto.showPicker;
  const addListener = EventTarget.prototype.addEventListener;
  const stopImmediate = Event.prototype.stopImmediatePropagation;
  const portPost = MessagePort.prototype.postMessage;
  const portStart = MessagePort.prototype.start;
  const getter = (proto, name) => Object.getOwnPropertyDescriptor(proto, name).get;
  const eventData = getter(MessageEvent.prototype, "data");
  const eventPorts = getter(MessageEvent.prototype, "ports");
  const eventSource = getter(MessageEvent.prototype, "source");
  const activation = navigator.userActivation;
  const activationIsActive = activation ? getter(UserActivation.prototype, "isActive") : null;
  const PageFile = File;
  const PageDataTransfer = DataTransfer;
  const PageEvent = Event;
  const PageDragEvent = DragEvent;
  const call = (fn, self, ...args) => Reflect.apply(fn, self, args);

  // ---- channel -------------------------------------------------------------

  let port = null;
  const outbox = [];
  const send = (msg) => (port ? call(portPost, port, msg) : outbox.push(msg));

  call(addListener, window, "message", (e) => {
    if (port || call(eventSource, e) !== window || call(eventData, e) !== CONNECT) return;
    const ports = call(eventPorts, e);
    if (!ports?.length) return;
    call(stopImmediate, e);
    port = ports[0];
    call(addListener, port, "message", (ev) => receive(call(eventData, ev)));
    call(portStart, port);
    for (const msg of outbox.splice(0)) call(portPost, port, msg);
  }, true);

  // ---- picker interception -------------------------------------------------

  let intercept = false;
  const opens = new Map(); // openId -> input waiting for files
  let openSeq = 0;
  let bypass = null; // input whose next click must reach the native picker
  let nativeNext = null; // input the user sent to the system dialog, which could not open it
  let pointerTarget = null;
  let dropTarget = null;

  const userActive = () => (activationIsActive ? call(activationIsActive, activation) : true);

  // Mirror the native rule: a picker opens only from a user gesture, on an
  // enabled file input that is not a folder picker.
  function wantsPicker(input) {
    return (
      intercept &&
      input instanceof HTMLInputElement &&
      input !== bypass &&
      input.type === "file" &&
      !input.disabled &&
      !input.webkitdirectory &&
      userActive() &&
      !takeNativeNext(input)
    );
  }

  function takeNativeNext(input) {
    if (input !== nativeNext) return false;
    nativeNext = null;
    return true;
  }

  function openPicker(input) {
    const openId = ++openSeq;
    opens.set(openId, input);
    send({ kind: "open", mode: "input", openId, accept: input.accept || "", multiple: input.multiple });
  }

  InputProto.click = function click() {
    if (wantsPicker(this)) return void openPicker(this);
    return Reflect.apply(nativeClick, this, arguments);
  };
  if (nativeShowPicker) {
    InputProto.showPicker = function showPicker() {
      if (wantsPicker(this)) return void openPicker(this);
      return Reflect.apply(nativeShowPicker, this, arguments);
    };
  }
  // Direct clicks on a visible input (and <label> activation) never call
  // .click(); catch them in the capture phase, before the native dialog.
  call(addListener, document, "click", (e) => {
    const target = e.composedPath()[0];
    if (!wantsPicker(target)) return;
    e.preventDefault();
    call(stopImmediate, e);
    openPicker(target);
  }, true);

  const track = (e) => (pointerTarget = e.composedPath()[0]);
  call(addListener, document, "mousemove", track, true);
  call(addListener, document, "mouseover", track, true);
  call(addListener, document, "mouseout", (e) => e.relatedTarget || (pointerTarget = null), true);

  // Ctrl/Cmd+Shift+F: drop files onto whatever is under the pointer, for sites
  // with a dropzone and no file input. The key goes to the focused frame, which
  // may not be the one under the pointer, so bridge.js asks the top frame to
  // find it and that frame gets "dropHere".
  call(addListener, window, "keydown", (e) => {
    if (!intercept || !e.isTrusted || !e.shiftKey || !(e.ctrlKey || e.metaKey) || e.code !== "KeyF") return;
    e.preventDefault();
    call(stopImmediate, e);
    send({ kind: "dropKey" });
  }, true);

  function dropHere() {
    dropTarget = pointerTarget?.isConnected ? pointerTarget : document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    send({ kind: "open", mode: "drop", multiple: true, accept: "" });
  }

  function openNative(input) {
    bypass = input;
    try {
      if (nativeShowPicker) call(nativeShowPicker, input);
      else call(nativeClick, input);
    } catch {
      // No user activation here (the picker ran in the top frame, and a click
      // there does not activate a cross-origin frame). Let the next click through.
      nativeNext = input;
    } finally {
      bypass = null;
    }
  }

  // ---- files into the page -------------------------------------------------

  const toFiles = (list) =>
    list.map((f) => new PageFile([f.blob], f.name, { type: f.type, lastModified: f.lastModified }));

  function assign(input, files) {
    const dt = new PageDataTransfer();
    for (const file of files) dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new PageEvent("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new PageEvent("change", { bubbles: true }));
  }

  function drop(target, files) {
    const dt = new PageDataTransfer();
    for (const file of files) dt.items.add(file);
    const r = target.getBoundingClientRect();
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
      dataTransfer: dt,
    };
    for (const type of ["dragenter", "dragover", "drop"]) target.dispatchEvent(new PageDragEvent(type, init));
  }

  // ---- messages from bridge.js ---------------------------------------------

  const calls = new Map();
  let callSeq = 0;

  function receive(msg) {
    switch (msg?.kind) {
      case "state":
        intercept = Boolean(msg.intercept);
        break;
      case "fill": {
        const input = opens.get(msg.openId);
        opens.delete(msg.openId);
        if (input) assign(input, toFiles(msg.files));
        break;
      }
      case "cancel":
        opens.delete(msg.openId);
        break;
      case "native": {
        const input = opens.get(msg.openId);
        opens.delete(msg.openId);
        if (input) openNative(input);
        break;
      }
      case "drop":
        if (dropTarget?.isConnected) drop(dropTarget, toFiles(msg.files));
        dropTarget = null;
        break;
      case "dropHere":
        dropHere();
        break;
      case "frameOp":
        runFrameOp(msg);
        break;
      case "result": {
        const pending = calls.get(msg.id);
        calls.delete(msg.id);
        if (pending) msg.ok ? pending.resolve(msg.value) : pending.reject(new Error(msg.error));
        break;
      }
    }
  }

  // ---- window.botdrop ---------------------------------------------------
  //
  // Usable only once the page presents a token from a daemon started with
  // --automation (unlock). Before that, status() says only that it is locked.

  function rpc(method, args = {}) {
    return new Promise((resolve, reject) => {
      const id = ++callSeq;
      calls.set(id, { resolve, reject });
      send({ kind: "call", id, method, args });
      if (!port) {
        setTimeout(() => {
          if (port || !calls.delete(id)) return;
          reject(new Error("botdrop: the extension is not active on this page; reload it"));
        }, 3000);
      }
    });
  }

  function resolveElement(target) {
    let el = target;
    if (typeof target === "number") {
      el = document.querySelectorAll('input[type="file"]')[target];
      if (!el) throw new Error(`botdrop: no file input at index ${target}`);
    } else if (typeof target === "string") {
      el = document.querySelector(target);
      if (!el) throw new Error(`botdrop: nothing matches ${JSON.stringify(target)}`);
    }
    if (el?.ownerDocument && el.ownerDocument !== document) {
      throw new Error("botdrop: that element is inside a frame; use botdrop.frame(iframe).attach(...)");
    }
    if (!(el instanceof Element)) throw new Error("botdrop: target is not an element");
    return el;
  }

  function resolveInput(target) {
    const el = resolveElement(target);
    if (!(el instanceof HTMLInputElement) || el.type !== "file") {
      throw new Error("botdrop: target is not an <input type=file>");
    }
    if (!el.isConnected) throw new Error("botdrop: that input is not in the document");
    return el;
  }

  const asList = (paths) => (Array.isArray(paths) ? paths : [paths]).map(String);

  /**
   * Read each distinct path once, in one request. `grant` is set when the top
   * frame sent this frame the work (botdrop.frame): the read then uses the
   * token bridge.js holds for that one operation, not this page's own unlock.
   */
  async function readPaths(paths, grant) {
    const unique = [...new Set(paths)];
    if (!unique.length) throw new Error("botdrop: no paths given");
    const { files } = await rpc("read", grant ? { paths: unique, grant } : { paths: unique });
    const byPath = new Map(files.map((f) => [f.path, f]));
    return (p) => byPath.get(p);
  }

  async function filesFor(paths, grant) {
    const get = await readPaths(paths, grant);
    return toFiles(paths.map(get));
  }

  // The operations that put files into this document, shared by the page's own
  // calls and by work the top frame routes here.
  const ops = {
    async attach({ target, paths }, grant) {
      const input = resolveInput(target);
      const list = asList(paths);
      if (list.length > 1 && !input.multiple) throw new Error("botdrop: that input takes one file");
      const files = await filesFor(list, grant);
      assign(input, files);
      return { files: files.map((f) => f.name) };
    },

    async attachMany({ pairs }, grant) {
      if (!Array.isArray(pairs)) throw new Error("botdrop: attachMany expects [[target, paths], ...]");
      const jobs = pairs.map(([target, paths]) => {
        try {
          return { input: resolveInput(target), paths: asList(paths) };
        } catch (err) {
          return { error: err.message };
        }
      });
      const get = await readPaths(jobs.flatMap((j) => j.paths ?? []), grant);
      return jobs.map((job) => {
        if (job.error) return { ok: false, error: job.error };
        const files = toFiles(job.paths.map(get));
        assign(job.input, files);
        return { ok: true, files: files.map((f) => f.name) };
      });
    },

    async drop({ target, paths }, grant) {
      const el = resolveElement(target);
      const files = await filesFor(asList(paths), grant);
      drop(el, files);
      return { files: files.map((f) => f.name) };
    },
  };

  async function runFrameOp({ id, op, args }) {
    try {
      if (!Object.hasOwn(ops, op)) throw new Error(`botdrop: unknown operation ${op}`);
      send({ kind: "opDone", id, ok: true, value: await ops[op](args, id) });
    } catch (err) {
      send({ kind: "opDone", id, ok: false, error: err.message });
    }
  }

  // Elements cannot cross to bridge.js or to another frame, so an element
  // target is named by a one-off attribute while the call runs.
  function nameTarget(target, marks) {
    if (typeof target === "number" || typeof target === "string") return target;
    if (!(target?.ownerDocument && typeof target.setAttribute === "function")) {
      throw new Error("botdrop: a target is a selector, an element or an index");
    }
    const mark = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    target.setAttribute("data-botdrop-ref", mark);
    marks.push(target);
    return `[data-botdrop-ref="${mark}"]`;
  }

  /** The same calls, run inside a frame of this page with this page's unlock. */
  function frameApi(chain) {
    const run = async (op, build) => {
      const marks = [];
      try {
        const frames = chain.map((f) => nameTarget(f, marks));
        return await rpc("frameOp", { frames, op, args: build((t) => nameTarget(t, marks)) });
      } finally {
        for (const el of marks) el.removeAttribute("data-botdrop-ref");
      }
    };
    return Object.freeze({
      attach: (target, paths) => run("attach", (name) => ({ target: name(target), paths: asList(paths) })),
      attachMany: (pairs) =>
        run("attachMany", (name) => {
          if (!Array.isArray(pairs)) throw new Error("botdrop: attachMany expects [[target, paths], ...]");
          return { pairs: pairs.map(([target, paths]) => [name(target), asList(paths)]) };
        }),
      drop: (target, paths) => run("drop", (name) => ({ target: name(target), paths: asList(paths) })),
      frame: (target) => frameApi([...chain, target]),
    });
  }

  const api = {
    version: VERSION,

    /** {unlocked, root, port}. Safe to call any time. */
    status: () => rpc("status"),

    /** Open this page to the daemon that printed `token`. {unlocked, root, port} */
    unlock: (token) => rpc("unlock", { token: String(token ?? "") }),

    /** {exists, isDir, name, path, size, type, mtime} */
    stat: (path) => rpc("stat", { path: String(path) }),

    /** One directory level, sorted: {dir, entries:[{name, isDir, size?}], truncated} */
    list: (dir, opts) => rpc("list", { path: dir == null ? "" : String(dir), glob: opts?.glob ? String(opts.glob) : "" }),

    /** The file as a page File object. */
    async file(path) {
      return (await filesFor([String(path)]))[0];
    },
    async readBytes(path) {
      return (await api.file(path)).arrayBuffer();
    },
    async read(path) {
      return (await api.file(path)).text();
    },
    async readJSON(path) {
      return JSON.parse(await api.read(path));
    },

    /** Put file(s) into one <input type=file>. target: selector, element or index. */
    attach: (target, paths) => ops.attach({ target, paths }),

    /** Many inputs, one request: attachMany([[0, 'a.png'], ['#cv', 'cv.pdf']]) */
    attachMany: (pairs) => ops.attachMany({ pairs }),

    /** Synthesize a drag-and-drop of file(s) onto any element. */
    drop: (target, paths) => ops.drop({ target, paths }),

    /**
     * attach/attachMany/drop inside an iframe, cross-origin ones included, with
     * this page's unlock: botdrop.frame('#upload').attach(0, 'a.pdf').
     * frame: selector, element, or index among iframe/frame elements. Chain
     * .frame() for nested frames. The frame's own scripts get no access.
     */
    frame: (target) => frameApi([target]),
  };

  try {
    Object.defineProperty(window, "botdrop", { value: Object.freeze(api), enumerable: false });
  } catch {
    // Something already owns window.botdrop; leave the page alone.
  }
})();
