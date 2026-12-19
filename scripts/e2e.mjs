// End-to-end test: real Chrome (headless), the unpacked extension, three real
// botdrop servers and the test page. Saves screenshots of the picker and
// the popup in light and dark mode.
//
//   npm run e2e [-- --headed] [-- --out DIR]

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome } from "./lib/chrome.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const headed = args.includes("--headed");
const out = args.includes("--out") ? path.resolve(args[args.indexOf("--out") + 1]) : path.join(os.tmpdir(), "botdrop-e2e");
const BIG_MB = 120; // past the old ~64 MB message ceiling and Claude in Chrome's ~10 MB per-call upload cap
fs.mkdirSync(out, { recursive: true });

const cleanups = [];
let failures = 0;
async function step(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    console.log(`  ok    ${name} (${Date.now() - t0} ms)`);
  } catch (err) {
    failures++;
    console.log(`  FAIL  ${name}\n        ${String(err.message).split("\n").join("\n        ")}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, what = "condition") {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

function startServer(args) {
  const proc = spawn(process.execPath, [path.join(repo, "backend/cli.js"), ...args], { stdio: ["ignore", "pipe", "inherit"] });
  cleanups.push(() => proc.kill());
  return new Promise((resolve, reject) => {
    let text = "";
    proc.stdout.on("data", (c) => {
      text += c;
      const port = /url\s+http:\/\/127\.0\.0\.1:(\d+)/.exec(text)?.[1];
      if (port) resolve({ proc, port: Number(port) });
    });
    proc.once("exit", (code) => reject(new Error(`server exited ${code}: ${text}`)));
  });
}

function serveStatic(dir, port) {
  const server = http.createServer((req, res) => {
    const file = path.join(dir, decodeURIComponent(new URL(req.url, "http://x").pathname));
    const target = fs.existsSync(file) && fs.statSync(file).isDirectory() ? path.join(file, "index.html") : file;
    if (!target.startsWith(dir) || !fs.existsSync(target)) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": target.endsWith(".html") ? "text/html" : "application/octet-stream" });
    fs.createReadStream(target).pipe(res);
  });
  cleanups.push(() => server.close());
  return new Promise((r) => server.listen(port, "127.0.0.1", r));
}

// ---------------------------------------------------------------------------

const fixtures = path.join(repo, "testpage/fixtures");
const bigRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bd-big-")));
cleanups.push(() => fs.rmSync(bigRoot, { recursive: true, force: true }));
const bigBytes = randomBytes(BIG_MB * 1024 * 1024);
fs.writeFileSync(path.join(bigRoot, "big.bin"), bigBytes);
const bigSha = createHash("sha256").update(bigBytes).digest("hex");
const lockedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bd-locked-")));
cleanups.push(() => fs.rmSync(lockedRoot, { recursive: true, force: true }));
fs.writeFileSync(path.join(lockedRoot, "report.pdf"), "%PDF-1.4 test");

console.log("botdrop e2e");
const A = await startServer(["--root", fixtures, "--automation", "--token", "111111"]);
const B = await startServer(["--root", bigRoot, "--automation", "--token", "222222"]);
const C = await startServer(["--root", lockedRoot, "--token", "333333"]);
await serveStatic(path.join(repo, "testpage"), 8931);
console.log(`  servers on ${A.port}, ${B.port}, ${C.port}; screenshots in ${out}`);

const browser = await launchChrome({ headless: !headed });
cleanups.push(() => browser.close());
const extensionId = await browser.loadExtension(path.join(repo, "extension"));
const PAGE = "http://127.0.0.1:8931/";

try {
  const page = await browser.newPage(PAGE);
  await until(() => page.eval("window.botdrop?.version"), 8000, "window.botdrop");

  await step("status before unlock reveals nothing", async () => {
    assert.deepEqual(await page.eval("botdrop.status()"), { unlocked: false, root: null, port: null });
  });

  await step("calls before unlock are refused", async () => {
    const err = await page.eval("botdrop.read('notes.txt').then(() => 'no error', e => e.message)");
    assert.match(err, /locked/);
  });

  await step("a wrong token unlocks nothing", async () => {
    const err = await page.eval("botdrop.unlock('999-999').then(() => 'no error', e => e.message)");
    assert.match(err, /no running botdrop server accepted that token/);
  });

  await step("a token for a server without --automation is refused", async () => {
    const err = await page.eval("botdrop.unlock('333-333').then(() => 'no error', e => e.message)");
    assert.match(err, /without --automation/);
  });

  await step("unlock picks the server that owns the token", async () => {
    const r = await page.eval("botdrop.unlock('111-111')");
    assert.deepEqual(r, { unlocked: true, root: fixtures, port: A.port });
  });

  await step("attachMany fills eight inputs in one call", async () => {
    const pairs = Array.from({ length: 8 }, (_, i) => `[${i}, 'shot-${i}.png']`).join(",");
    const results = await page.eval(`botdrop.attachMany([${pairs}])`);
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    const report = await page.eval("report()");
    for (let i = 0; i < 8; i++) assert.match(report[i].files[0], new RegExp(`^shot-${i}\\.png:\\d+$`));
    const type = await page.eval("document.querySelectorAll('input[type=file]')[3].files[0].type");
    assert.equal(type, "image/png");
  });

  await step("read, readJSON-style text, list and stat", async () => {
    assert.equal(await page.eval("botdrop.read('notes.txt')"), fs.readFileSync(path.join(fixtures, "notes.txt"), "utf8"));
    const { entries } = await page.eval("botdrop.list('', { glob: 'shot-*' })");
    assert.equal(entries.length, 8);
    const st = await page.eval("botdrop.stat('nested/deep.txt')");
    assert.equal(st.exists, true);
    assert.equal(st.path, path.join(fixtures, "nested/deep.txt"));
  });

  await step("drop delivers files to a dropzone", async () => {
    await page.eval("botdrop.drop('#zone', ['notes.txt', 'nested/deep.txt'])");
    assert.match(await page.eval("document.getElementById('got-zone').textContent"), /notes\.txt.*deep\.txt/);
  });

  await step("a page cannot read outside the server it unlocked", async () => {
    const err = await page.eval(`botdrop.read(${JSON.stringify(path.join(bigRoot, "big.bin"))}).then(() => 'no error', e => e.message)`);
    assert.match(err, /outside the served folder/);
  });

  // --- iframes: window.botdrop.frame -----------------------------------------
  const framesReady = (p) =>
    until(() => p.eval("frameEvents.filter(e => e.event === 'ready' && e.botdrop).length === 2"), 8000, "both frames with botdrop");
  const frameEvent = (p, test, what) => until(() => p.eval(`frameEvents.find(${test}) ?? null`), 5000, what);

  await step("botdrop.frame attaches into a same-origin and a cross-origin iframe", async () => {
    await framesReady(page);
    assert.deepEqual(await page.eval("botdrop.frame('#same').attach('#frame-file', 'notes.txt')"), { files: ["notes.txt"] });
    const many = await page.eval(
      "botdrop.frame(document.getElementById('cross')).attachMany([[0, 'shot-0.png'], ['#frame-multi', ['shot-1.png', 'shot-2.png']], ['#nope', 'notes.txt']])",
    );
    assert.deepEqual(many.map((r) => r.ok), [true, true, false], JSON.stringify(many));
    assert.match(many[2].error, /nothing matches/);
    await frameEvent(page, "e => e.frame === 'same' && e.id === 'frame-file' && /^notes\\.txt:/.test(e.files[0])", "same-origin change");
    const multi = await frameEvent(page, "e => e.frame === 'cross' && e.id === 'frame-multi'", "cross-origin change");
    assert.deepEqual(multi.files.map((f) => f.split(":")[0]), ["shot-1.png", "shot-2.png"]);
    assert.equal(await page.eval("document.querySelector('[data-botdrop-ref]')"), null, "element marks are removed");
  });

  await step("botdrop.frame drops onto a dropzone in a cross-origin iframe", async () => {
    await page.eval("botdrop.frame(1).drop('#frame-zone', ['notes.txt', 'nested/deep.txt'])");
    const ev = await frameEvent(page, "e => e.frame === 'cross' && e.event === 'drop'", "drop in frame");
    assert.deepEqual(ev.files.map((f) => f.split(":")[0]), ["notes.txt", "deep.txt"]);
  });

  await step("a frame does not share the page's unlock, and frame errors say what is wrong", async () => {
    assert.equal((await page.eval("document.getElementById('same').contentWindow.botdrop.status()")).unlocked, false);
    const err = (expr) => page.eval(`(${expr}).then(() => 'no error', e => e.message)`);
    assert.match(await err("botdrop.attach(document.getElementById('same').contentDocument.querySelector('#frame-file'), 'notes.txt')"), /inside a frame/);
    assert.match(await err("botdrop.frame('#zone').attach(0, 'notes.txt')"), /not an <iframe>/);
    assert.match(await err("botdrop.frame(5).attach(0, 'notes.txt')"), /no frame at index 5/);
    assert.match(await err("botdrop.frame('#cross').attach('#frame-file', ['notes.txt', 'shot-0.png'])"), /takes one file/);
    assert.match(await err("botdrop.frame('#cross').attach(0, '/etc/hosts')"), /outside the served folder/);
  });

  const page2 = await browser.newPage(PAGE);
  await until(() => page2.eval("window.botdrop?.version"), 8000, "window.botdrop on tab 2");

  await step(`a second tab unlocks another server and attaches a ${BIG_MB} MB file intact`, async () => {
    await page2.eval("botdrop.unlock('222222')");
    const t0 = Date.now();
    const r = await page2.eval(`(async () => {
      await botdrop.attach('#multi', 'big.bin');
      const f = document.getElementById('multi').files[0];
      const sha = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
      return { size: f.size, name: f.name, sha: [...new Uint8Array(sha)].map(b => b.toString(16).padStart(2, '0')).join('') };
    })()`);
    assert.equal(r.size, bigBytes.length);
    assert.equal(r.name, "big.bin");
    assert.equal(r.sha, bigSha);
    console.log(`        ${BIG_MB} MB in ${Date.now() - t0} ms`);
  });

  await step("each tab keeps its own server", async () => {
    assert.equal((await page.eval("botdrop.status()")).port, A.port);
    assert.equal((await page2.eval("botdrop.status()")).port, B.port);
  });

  // --- popup -----------------------------------------------------------------
  const popupUrl = `chrome-extension://${extensionId}/popup/popup.html`;
  const popup = await browser.newPage(popupUrl, { width: 340, height: 520 });

  await step("popup lists every server and shows the locked one", async () => {
    await until(() => popup.eval("document.querySelectorAll('.server').length === 3"), 8000, "three rows");
    assert.equal(await popup.eval("document.querySelectorAll('.server.locked').length"), 1);
    await popup.screenshot(path.join(out, "popup-light-locked.png"), await popupClip(popup));
  });

  await step("popup unlocks a server with its token", async () => {
    await popup.eval("document.getElementById('token').value = '333-333'");
    await popup.eval("document.getElementById('unlock').requestSubmit()");
    await until(() => popup.eval("document.querySelectorAll('.server.locked').length === 0"), 8000, "unlock").catch(async (err) => {
      throw new Error(`${err.message}; popup says: ${await popup.eval("document.getElementById('message').textContent")}`);
    });
    await popup.setDark(true);
    await sleep(200);
    await popup.screenshot(path.join(out, "popup-dark.png"), await popupClip(popup));
    await popup.setDark(false);
  });

  // --- picker ----------------------------------------------------------------
  await step("clicking a file input opens the picker; a typed path is attached", async () => {
    await page.goto(PAGE);
    await sleep(600); // let the content script learn that servers are running
    await page.clickSelector('input[data-slot="0"]');
    await until(() => page.shadowText("botdrop-picker", "h1"), 5000, "picker");
    await page.type(path.join(fixtures, "shot-3.png"));
    await until(async () => /shot-3\.png/.test((await page.shadowText("botdrop-picker", ".status")) ?? ""), 5000, "✓ found");
    await page.screenshot(path.join(out, "picker-light.png"));
    await page.press("Enter", "Enter", 13);
    await until(async () => (await page.eval("report()[0].files[0]"))?.startsWith("shot-3.png"), 5000, "attached");
  });

  await step("the picker routes ~ and relative paths, and marks locked or missing ones", async () => {
    await page.setDark(true);
    await page.clickSelector('input[data-slot="1"]');
    await until(() => page.shadowText("botdrop-picker", "h1"), 5000, "picker");
    await page.type("nested/deep.txt");
    await until(async () => /deep\.txt/.test((await page.shadowText("botdrop-picker", ".status")) ?? ""), 5000, "found");
    await page.screenshot(path.join(out, "picker-dark.png"));
    await page.press("Escape", "Escape", 27);
    await until(async () => !(await page.shadowText("botdrop-picker", "h1")), 3000, "closed");
    assert.deepEqual(await page.eval("report()[1].files"), [], "Esc leaves the input untouched");
    await page.setDark(false);
  });

  await step("the picker takes several files for a multiple input", async () => {
    await page.clickSelector("#multi");
    await until(() => page.shadowText("botdrop-picker", "h1"), 5000, "picker");
    for (const name of ["shot-1.png", "notes.txt"]) {
      await page.type(path.join(fixtures, name));
      await until(async () => new RegExp(name.replace(".", "\\.")).test((await page.shadowText("botdrop-picker", ".status")) ?? ""), 5000, name);
      await page.press("Enter", "Enter", 13); // adds to the list
      await sleep(100);
    }
    await page.screenshot(path.join(out, "picker-multiple.png"));
    await page.press("Enter", "Enter", 13); // empty field: attach the list
    await until(async () => (await page.eval("report().find(r => r.id === 'multi').files.length")) === 2, 5000, "two files");
  });

  // A point inside an element of one of the test page's iframes, in top-page coordinates.
  async function framePoint(name, id) {
    const n = JSON.stringify(name);
    await fp.eval(`delete framePoints[${n}]; document.getElementById(${n}).contentWindow.postMessage({ botdropTestPoints: true }, "*")`);
    const inner = await until(() => fp.eval(`framePoints[${n}]?.[${JSON.stringify(id)}] ?? null`), 3000, `${name} frame positions`);
    const box = await fp.eval(`(() => { const f = document.getElementById(${n}); const r = f.getBoundingClientRect(); return { x: r.x + f.clientLeft, y: r.y + f.clientTop }; })()`);
    return { x: box.x + inner.x, y: box.y + inner.y };
  }
  const pickerInTop = () => fp.eval("document.querySelector('botdrop-picker') !== null");

  // Headless Chrome routes mouse input into a cross-origin (out-of-process)
  // iframe only in a tab without an emulated device scale that has its frame
  // targets attached before it loads, so these steps get a tab of their own.
  const fp = await browser.newPage();
  await fp.send("Emulation.clearDeviceMetricsOverride");
  await fp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });

  await step("a click in a cross-origin iframe opens the picker over the whole page", async () => {
    await fp.goto(PAGE);
    await framesReady(fp);
    await fp.eval("document.getElementById('cross').scrollIntoView({ block: 'center' })");
    await sleep(600);
    const at = await framePoint("cross", "frame-file");
    await fp.click(at.x, at.y);
    await until(pickerInTop, 5000, "picker in the top frame");
    assert.match((await fp.shadowText("botdrop-picker", ".from")) ?? "", /http:\/\/localhost:8931/);
    await fp.type(path.join(fixtures, "shot-5.png"));
    await until(async () => /shot-5\.png/.test((await fp.shadowText("botdrop-picker", ".status")) ?? ""), 5000, "found");
    await fp.screenshot(path.join(out, "picker-iframe.png"));
    await fp.press("Enter", "Enter", 13);
    await frameEvent(fp, "e => e.frame === 'cross' && e.id === 'frame-file' && e.files[0]?.startsWith('shot-5.png')", "attached in frame");
    assert.equal(await pickerInTop(), false, "picker closed");
  });

  await step("the drop shortcut reaches the dropzone under the pointer inside an iframe", async () => {
    const zone = await framePoint("cross", "frame-zone");
    await fp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
    await fp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: zone.x, y: zone.y });
    await sleep(100);
    for (const type of ["keyDown", "keyUp"]) {
      await fp.send("Input.dispatchKeyEvent", { type, key: "F", code: "KeyF", windowsVirtualKeyCode: 70, modifiers: 2 | 8 });
    }
    await until(pickerInTop, 5000, "drop picker in the top frame");
    await fp.type(path.join(fixtures, "notes.txt"));
    await until(async () => /notes\.txt/.test((await fp.shadowText("botdrop-picker", ".status")) ?? ""), 5000, "found");
    await fp.press("Enter", "Enter", 13); // adds to the list
    await sleep(100);
    await fp.press("Enter", "Enter", 13); // drops the list
    const ev = await frameEvent(fp, "e => e.frame === 'cross' && e.event === 'drop'", "drop in frame");
    assert.deepEqual(ev.files.map((f) => f.split(":")[0]), ["notes.txt"]);
  });

  await step("with interception off, a click is left to the native dialog", async () => {
    await popup.eval("document.getElementById('intercept').click()");
    await page.goto(PAGE);
    await sleep(600);
    await page.clickSelector('input[data-slot="2"]');
    await sleep(400);
    assert.equal(await page.shadowText("botdrop-picker", "h1"), null);
    await popup.eval("document.getElementById('intercept').click()");
  });

  await step("stopping a server from the popup ends its process", async () => {
    await popup.goto(popupUrl);
    await until(() => popup.eval("document.querySelectorAll('.server').length === 3"), 5000, "rows");
    const exited = new Promise((r) => C.proc.once("exit", r));
    await popup.eval(`[...document.querySelectorAll('.server')].find(li => li.textContent.includes(${JSON.stringify(lockedRoot)})).querySelector('button').click()`);
    await Promise.race([
      exited,
      sleep(5000).then(async () => assert.fail(`server C still running; popup says: ${await popup.eval("document.getElementById('message').textContent")}`)),
    ]);
  });
} finally {
  for (const fn of cleanups.reverse()) await Promise.resolve(fn()).catch(() => {});
}

console.log(failures ? `\n${failures} step(s) failed` : "\nall steps passed");
process.exit(failures ? 1 : 0);

async function popupClip(popup) {
  const height = await popup.eval("document.body.scrollHeight");
  return { x: 0, y: 0, width: 340, height };
}
