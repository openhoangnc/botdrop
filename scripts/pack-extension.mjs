// Zip extension/ for the Chrome Web Store: dist/botdrop-extension-<version>.zip
//
//   npm run pack:extension

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const src = path.join(repo, "extension");
const { version } = JSON.parse(fs.readFileSync(path.join(src, "manifest.json"), "utf8"));
const out = path.join(repo, "dist", `botdrop-extension-${version}.zip`);

fs.mkdirSync(path.dirname(out), { recursive: true });
fs.rmSync(out, { force: true });
// icon.svg is only the source for the PNGs.
const r = spawnSync("zip", ["-r", "-X", "-q", out, ".", "-x", "*.DS_Store", "icons/icon.svg"], { cwd: src, stdio: "inherit" });
if (r.status !== 0) process.exit(r.status ?? 1);
console.log(`${path.relative(repo, out)} (${(fs.statSync(out).size / 1024).toFixed(0)} KB)`);
