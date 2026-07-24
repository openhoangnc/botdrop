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

  function fillInput(inputId, nonce, files) {
    const rec = pending.get(inputId);
    if (!rec) return;
    // The nonce must match the one we issued for this open. This is what stops
    // an unrelated page script from injecting arbitrary files into an input.
    if (rec.nonce !== nonce) return;
    pending.delete(inputId);

    const input = rec.input;
    const dt = buildFileList(files);

    // THE FILES SETTER. Assigning a DataTransfer's FileList to input.files is
    // the one supported way to programmatically populate a file input. It only
    // works because `dt` is a page-realm object (see file header).
    input.files = dt.files;

    // Notify page/framework code exactly as a native selection would.
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // --- Injection: synthesize a drag-and-drop (Phase 5) ---------------------

  function synthesizeDrop(files) {
    const target = lastPointerTarget && lastPointerTarget.isConnected
      ? lastPointerTarget
      : document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    if (!target) return;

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
        // knows we're live. Include current constraints? Not needed.
        channelId = d.channelId;
        backendUp = !!d.up;
        post("hello-ack", {});
        break;

      case "status":
        if (d.channelId !== channelId) return;
        backendUp = !!d.up;
        break;

      case "fill":
        if (d.channelId !== channelId) return;
        fillInput(d.inputId, d.nonce, d.files || []);
        break;

      case "drop":
        if (d.channelId !== channelId) return;
        // Drop mode has no pre-registered input; channelId is the guard.
        synthesizeDrop(d.files || []);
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
