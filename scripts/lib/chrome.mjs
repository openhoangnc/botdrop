// Minimal Chrome driver over the DevTools protocol, no dependencies.
//
// Uses --remote-debugging-pipe because Extensions.loadUnpacked only works on
// a pipe connection; branded Chrome ignores --load-extension since v137.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CHROME_PATHS = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);

export async function launchChrome({ headless = true, args = [] } = {}) {
  const executable = CHROME_PATHS.find((p) => fs.existsSync(p));
  if (!executable) throw new Error("Chrome not found; set CHROME_PATH");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fb-chrome-"));
  const proc = spawn(
    executable,
    [
      "--remote-debugging-pipe",
      "--enable-unsafe-extension-debugging",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-search-engine-choice-screen",
      "--window-size=1280,900",
      ...(headless ? ["--headless=new"] : []),
      ...args,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );
  const browser = new Browser(proc, profile);
  await browser.send("Target.setDiscoverTargets", { discover: true });
  return browser;
}

class Browser {
  constructor(proc, profile) {
    this.proc = proc;
    this.profile = profile;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Set();
    let buffer = "";
    proc.stdio[4].on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let end;
      while ((end = buffer.indexOf("\0")) !== -1) {
        const msg = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject, method } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result);
        } else {
          for (const fn of this.listeners) fn(msg);
        }
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.proc.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });
  }

  /** Resolve with the first event matching `method` (and `test`), or reject after `ms`. */
  waitFor(method, test = () => true, ms = 10_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(fn);
        reject(new Error(`timed out waiting for ${method}`));
      }, ms);
      const fn = (msg) => {
        if (msg.method === method && test(msg.params, msg.sessionId)) {
          clearTimeout(timer);
          this.listeners.delete(fn);
          resolve(msg.params);
        }
      };
      this.listeners.add(fn);
    });
  }

  async loadExtension(dir) {
    const { id } = await this.send("Extensions.loadUnpacked", { path: dir });
    return id;
  }

  async newPage(url = "about:blank", { width = 1280, height = 900, dark = false } = {}) {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new Page(this, targetId, sessionId);
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
    await page.setDark(dark);
    if (url !== "about:blank") await page.goto(url);
    return page;
  }

  async close() {
    try {
      await this.send("Browser.close");
    } catch {}
    await new Promise((r) => (this.proc.exitCode !== null ? r() : this.proc.once("exit", r)));
    fs.rmSync(this.profile, { recursive: true, force: true });
  }
}

class Page {
  constructor(browser, targetId, sessionId) {
    this.browser = browser;
    this.targetId = targetId;
    this.sessionId = sessionId;
  }

  send(method, params = {}) {
    return this.browser.send(method, params, this.sessionId);
  }

  async goto(url) {
    const loaded = this.browser.waitFor("Page.loadEventFired", (_, s) => s === this.sessionId);
    await this.send("Page.navigate", { url });
    await loaded;
  }

  setDark(dark) {
    return this.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }],
    });
  }

  /** Evaluate in the page's main world; awaits promises, returns JSON values, throws page errors. */
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    }
    return r.result.value;
  }

  async screenshot(file, clip) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
    fs.writeFileSync(file, Buffer.from(data, "base64"));
  }

  /** A real (trusted) click, which also gives the page user activation. */
  async click(x, y) {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    }
  }

  async clickSelector(selector) {
    const box = await this.eval(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
    await this.click(box.x, box.y);
  }

  type(text) {
    return this.send("Input.insertText", { text });
  }

  async press(key, code = key, keyCode = 0) {
    for (const type of ["keyDown", "keyUp"]) {
      await this.send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: keyCode });
    }
  }

  /** Text of the first node inside any shadow root (closed ones too) matching `selector`. */
  async shadowText(hostSelector, selector) {
    const { root } = await this.send("DOM.getDocument", { depth: -1, pierce: true });
    const host = findNode(root, (n) => n.localName === hostSelector);
    if (!host?.shadowRoots?.length) return null;
    const { nodeId } = await this.send("DOM.querySelector", { nodeId: host.shadowRoots[0].nodeId, selector });
    if (!nodeId) return null;
    const { object } = await this.send("DOM.resolveNode", { nodeId });
    const r = await this.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: "function () { return this.textContent; }",
      returnByValue: true,
    });
    return r.result.value;
  }
}

function findNode(node, test) {
  if (test(node)) return node;
  for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
    const hit = findNode(child, test);
    if (hit) return hit;
  }
  return null;
}
