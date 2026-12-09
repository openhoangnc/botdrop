// filebridge page script: MAIN world, document_start.
//
// Runs in the page's own JS realm, which is why it does the parts that need
// page objects: replacing the file picker on <input type=file>, building
// page-realm File/DataTransfer objects (frameworks reject foreign ones), and
// defining window.filebridge.
//
// It cannot use chrome.*. Everything else goes through bridge.js (ISOLATED
// world) over a private MessageChannel: bridge.js posts one port at
// document_start, this script's listener is registered first and takes it
// with stopImmediatePropagation, so page scripts never see the port and
// cannot read or forge channel traffic.
//
// Fallback guarantee: until bridge.js says a filebridge server is running
// (and interception is on), every patch passes straight through to the
// native picker.

(() => {
  "use strict";

  const VERSION = "0.3.0";
  const CONNECT = "filebridge:connect";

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
      userActive()
    );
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

  call(addListener, document, "mousemove", (e) => (pointerTarget = e.composedPath()[0]), true);

  // Ctrl/Cmd+Shift+F: drop files onto whatever is under the pointer, for sites
  // with a dropzone and no file input.
  call(addListener, window, "keydown", (e) => {
    if (!intercept || !e.isTrusted || !e.shiftKey || !(e.ctrlKey || e.metaKey) || e.code !== "KeyF") return;
    e.preventDefault();
    call(stopImmediate, e);
    dropTarget = pointerTarget?.isConnected ? pointerTarget : document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    send({ kind: "open", mode: "drop", multiple: true, accept: "" });
  }, true);

  function openNative(input) {
    bypass = input;
    try {
      if (nativeShowPicker) call(nativeShowPicker, input);
      else call(nativeClick, input);
    } catch {
      // No user activation left; the user can click the input again.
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
      case "result": {
        const pending = calls.get(msg.id);
        calls.delete(msg.id);
        if (pending) msg.ok ? pending.resolve(msg.value) : pending.reject(new Error(msg.error));
        break;
      }
    }
  }

  // ---- window.filebridge ---------------------------------------------------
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
          reject(new Error("filebridge: the extension is not active on this page; reload it"));
        }, 3000);
      }
    });
  }

  function resolveElement(target) {
    let el = target;
    if (typeof target === "number") {
      el = document.querySelectorAll('input[type="file"]')[target];
      if (!el) throw new Error(`filebridge: no file input at index ${target}`);
    } else if (typeof target === "string") {
      el = document.querySelector(target);
      if (!el) throw new Error(`filebridge: nothing matches ${JSON.stringify(target)}`);
    }
    if (!(el instanceof Element)) throw new Error("filebridge: target is not an element");
    return el;
  }

  function resolveInput(target) {
    const el = resolveElement(target);
    if (!(el instanceof HTMLInputElement) || el.type !== "file") {
      throw new Error("filebridge: target is not an <input type=file>");
    }
    if (!el.isConnected) throw new Error("filebridge: that input is not in the document");
    return el;
  }

  const asList = (paths) => (Array.isArray(paths) ? paths : [paths]).map(String);

  /** Read each distinct path once, in one request. */
  async function readPaths(paths) {
    const unique = [...new Set(paths)];
    if (!unique.length) throw new Error("filebridge: no paths given");
    const { files } = await rpc("read", { paths: unique });
    const byPath = new Map(files.map((f) => [f.path, f]));
    return (p) => byPath.get(p);
  }

  async function filesFor(paths) {
    const get = await readPaths(paths);
    return toFiles(paths.map(get));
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
    async attach(target, paths) {
      const input = resolveInput(target);
      const list = asList(paths);
      if (list.length > 1 && !input.multiple) throw new Error("filebridge: that input takes one file");
      const files = await filesFor(list);
      assign(input, files);
      return { files: files.map((f) => f.name) };
    },

    /** Many inputs, one request: attachMany([[0, 'a.png'], ['#cv', 'cv.pdf']]) */
    async attachMany(pairs) {
      if (!Array.isArray(pairs)) throw new Error("filebridge: attachMany expects [[target, paths], ...]");
      const jobs = pairs.map(([target, paths]) => {
        try {
          return { input: resolveInput(target), paths: asList(paths) };
        } catch (err) {
          return { error: err.message };
        }
      });
      const get = await readPaths(jobs.flatMap((j) => j.paths ?? []));
      return jobs.map((job) => {
        if (job.error) return { ok: false, error: job.error };
        const files = toFiles(job.paths.map(get));
        assign(job.input, files);
        return { ok: true, files: files.map((f) => f.name) };
      });
    },

    /** Synthesize a drag-and-drop of file(s) onto any element. */
    async drop(target, paths) {
      const el = resolveElement(target);
      const files = await filesFor(asList(paths));
      drop(el, files);
      return { files: files.map((f) => f.name) };
    },
  };

  try {
    Object.defineProperty(window, "filebridge", { value: Object.freeze(api), enumerable: false });
  } catch {
    // Something already owns window.filebridge; leave the page alone.
  }
})();
