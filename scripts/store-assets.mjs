// Chrome Web Store images: three 1280x800 screenshots and the 440x280 promo
// tile, from the real extension driving store/demo.html. Output: dist/store/.
//
//   npm run store:assets
//
// Demo folders live in /Users/Shared/botdrop-demo so the paths shown in the
// screenshots are short and name no one; they are removed afterwards.

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome } from "./lib/chrome.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const out = path.join(repo, "dist", "store");
const raw = path.join(out, "raw");
fs.mkdirSync(raw, { recursive: true });

const demo = "/Users/Shared/botdrop-demo";
const kit = path.join(demo, "launch-kit");
const brand = path.join(demo, "brand");
const cleanups = [() => fs.rmSync(demo, { recursive: true, force: true })];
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

// --- demo folders ------------------------------------------------------------
fs.mkdirSync(path.join(kit, "screenshots"), { recursive: true });
fs.mkdirSync(brand, { recursive: true });
fs.closeSync(fs.openSync(path.join(kit, "teaser.mp4"), "w"));
fs.truncateSync(path.join(kit, "teaser.mp4"), 120 * 1024 * 1024);
const png = fs.readFileSync(path.join(repo, "extension/icons/icon-128.png"));
for (const name of ["home", "editor", "sync", "offline"]) fs.writeFileSync(path.join(kit, "screenshots", `${name}.png`), png);
fs.writeFileSync(path.join(kit, "cover.png"), png);
fs.writeFileSync(path.join(brand, "logo.svg"), "<svg/>");

// --- servers -----------------------------------------------------------------
function startServer(args) {
  const proc = spawn(process.execPath, [path.join(repo, "backend/cli.js"), ...args], { stdio: ["ignore", "pipe", "inherit"] });
  cleanups.push(() => proc.kill());
  return new Promise((resolve, reject) => {
    let text = "";
    proc.stdout.on("data", (c) => {
      text += c;
      if (/url\s+http/.test(text)) resolve(proc);
    });
    proc.once("exit", (code) => reject(new Error(`server exited ${code}: ${text}`)));
  });
}
await startServer(["--root", kit, "--automation", "--token", "482913"]);
await startServer(["--root", brand, "--token", "735102"]);

const site = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html" });
  fs.createReadStream(path.join(repo, "store/demo.html")).pipe(res);
});
await new Promise((r) => site.listen(8933, "127.0.0.1", r));
cleanups.push(() => site.close());

// --- raw captures --------------------------------------------------------------
const browser = await launchChrome({ headless: true });
cleanups.push(() => browser.close());
try {
  const id = await browser.loadExtension(path.join(repo, "extension"));
  const PAGE = "http://127.0.0.1:8933/";

  const page = await browser.newPage(PAGE, { width: 1120, height: 640 });
  await until(() => page.eval("window.botdrop?.version"), 8000, "window.botdrop");
  await page.eval("botdrop.unlock('482913')");
  await sleep(300);

  // 1. The picker, opened by clicking the video input.
  await page.clickSelector("#video");
  await until(() => page.shadowText("botdrop-picker", "h1"), 5000, "picker");
  await page.type("teaser.mp4");
  await until(async () => /teaser\.mp4/.test((await page.shadowText("botdrop-picker", ".status")) ?? ""), 5000, "status");
  await until(async () => !(await page.shadowText("botdrop-picker", ".notice")), 3000, "no locked notice").catch(() => {});
  await sleep(300);
  await page.screenshot(path.join(raw, "picker.png"));
  await page.press("Escape", "Escape", 27);

  // 2. An agent fills the form in one call (narrower, so the code fits beside it).
  await page.send("Emulation.setDeviceMetricsOverride", { width: 900, height: 600, deviceScaleFactor: 2, mobile: false });
  await page.goto(PAGE);
  await until(() => page.eval("window.botdrop?.version"), 8000, "window.botdrop");
  await page.eval("botdrop.unlock('482913')");
  await page.eval(`botdrop.attachMany([
    ["#video", "teaser.mp4"],
    [1, "screenshots/home.png"], [2, "screenshots/editor.png"],
    [3, "screenshots/sync.png"], [4, "screenshots/offline.png"],
  ])`);
  await page.eval(`botdrop.drop("#zone", "cover.png")`);
  await sleep(300);
  await page.screenshot(path.join(raw, "agent.png"));

  // 3. The popup: one open folder, one locked.
  const popup = await browser.newPage(`chrome-extension://${id}/popup/popup.html`, { width: 340, height: 520 });
  await until(() => popup.eval("document.querySelectorAll('.server').length === 2"), 8000, "two rows");
  await sleep(300);
  const h = await popup.eval("document.body.scrollHeight");
  await popup.screenshot(path.join(raw, "popup.png"), { x: 0, y: 0, width: 340, height: h });

  // --- compose ----------------------------------------------------------------
  const icon = `data:image/svg+xml;base64,${fs.readFileSync(path.join(repo, "extension/icons/icon.svg")).toString("base64")}`;
  const css = `
    html,body{margin:0} body{width:1280px;height:800px;overflow:hidden;background:#f5c400;color:#1f2833;
      font-family:system-ui,-apple-system,sans-serif;position:relative}
    h1{font:700 46px/1.1 "DIN Alternate",system-ui;letter-spacing:-.5px;margin:0}
    p{font-size:22px;line-height:1.4;margin:12px 0 0;font-weight:500}
    .shot{border-radius:14px;box-shadow:0 18px 50px rgba(31,40,51,.28),0 0 0 1px rgba(31,40,51,.12);display:block}
    .code{background:#1f2833;color:#e6edf3;border-radius:14px;padding:20px 24px;font:500 17px/1.75 ui-monospace,Menlo,monospace;white-space:pre;
      box-shadow:0 18px 50px rgba(31,40,51,.35)}
    .k{color:#ff8fa3}.f{color:#8cc8ff}.s{color:#ffe27a}
    .stripe{position:absolute;left:0;right:0;bottom:0;height:12px;background:repeating-linear-gradient(-45deg,#1f2833 0 16px,#f5c400 16px 32px)}`;
  const frames = {
    "1-picker": `<div style="padding:44px 80px 0"><h1>Type a path instead of browsing a file dialog</h1>
        <p>Click any file input. The picker shows which served folder the file is in.</p></div>
      <img class="shot" src="raw/picker.png" style="position:absolute;left:80px;top:180px;width:1120px">`,
    "2-agent": `<div style="padding:44px 80px 0"><h1>AI agents fill a whole form in one call</h1>
        <p>Video, screenshots and a dropzone. No 50 MB cap: files stream in chunks.</p></div>
      <img class="shot" src="raw/agent.png" style="position:absolute;left:80px;top:180px;width:760px">
      <div class="code" style="position:absolute;left:868px;top:290px;font-size:14px;padding:18px 20px"><span class="k">await</span> botdrop.<span class="f">attachMany</span>([
  [<span class="s">"#video"</span>, <span class="s">"teaser.mp4"</span>],
  [1, <span class="s">"screenshots/home.png"</span>],
  [2, <span class="s">"screenshots/editor.png"</span>],
  …
])

<span class="k">await</span> botdrop.<span class="f">drop</span>(<span class="s">"#zone"</span>, <span class="s">"cover.png"</span>)</div>`,
    "3-popup": `<div style="position:absolute;left:96px;top:150px;width:560px">
        <img src="${icon}" style="width:84px;height:84px;margin:-8px 0 22px -8px">
        <h1>Every folder you serve, in the toolbar</h1>
        <p>Paste a token to open a folder. Each server stops by itself after 10 minutes unused, or press Stop.</p>
        <p style="margin-top:28px;font:600 21px ui-monospace,Menlo,monospace">npx botdrop --root ./launch-kit</p></div>
      <img class="shot" src="raw/popup.png" style="position:absolute;right:120px;top:${Math.max(40, Math.round(400 - (h * 1.35) / 2))}px;width:${Math.round(340 * 1.35)}px">`,
  };
  const render = async (name, body, width, height) => {
    const file = path.join(out, `${name}.html`);
    fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><style>${css}</style><body>${body}<div class="stripe"></div></body>`);
    const p = await browser.newPage("about:blank", { width, height });
    await p.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await p.goto(`file://${file}`);
    await sleep(300);
    await p.screenshot(path.join(out, `${name}.png`));
    fs.rmSync(file);
  };
  for (const [name, body] of Object.entries(frames)) await render(`screenshot-${name}`, body, 1280, 800);

  await render(
    "promo-small-440x280",
    `<style>body{width:440px;height:280px}</style>
     <div style="position:absolute;left:36px;top:56px;display:flex;align-items:center;gap:14px">
       <img src="${icon}" style="width:76px;height:76px;margin:-6px"><span style="font:700 64px/1 'DIN Alternate',system-ui;letter-spacing:-1px">botdrop</span></div>
     <p style="position:absolute;left:38px;top:150px;margin:0;font-size:23px;line-height:1.3;font-weight:600">Local files into web pages,<br>for AI agents and scripts</p>`,
    440,
    280,
  );
  console.log(`store images in ${path.relative(repo, out)}/`);
} finally {
  for (const fn of cleanups.reverse()) await Promise.resolve(fn()).catch(() => {});
}
