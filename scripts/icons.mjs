// Render extension/icons/*.png from extension/icons/icon.svg with headless Chrome.
//   icon-N.png  servers running (yellow)
//   idle-N.png  no server (grey); the service worker swaps between the two
// 16 and 32 px drop the text lines, which only blur at that size.
//
//   npm run icons

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome } from "./lib/chrome.mjs";

const dir = fileURLToPath(new URL("../extension/icons/", import.meta.url));
const source = fs.readFileSync(path.join(dir, "icon.svg"), "utf8");

const simplify = (svg) => svg.replace(/<path fill="#F5C400" d="M44 50[^>]*\/>/, "");
const idle = (svg) => svg.replaceAll("#F5C400", "#C9CFD7").replaceAll("#1F2833", "#56616F");

const browser = await launchChrome();
try {
  const page = await browser.newPage();
  await page.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  for (const size of [16, 32, 48, 128]) {
    await page.send("Emulation.setDeviceMetricsOverride", { width: size, height: size, deviceScaleFactor: 1, mobile: false });
    const base = size <= 32 ? simplify(source) : source;
    for (const [name, svg] of [["icon", base], ["idle", idle(base)]]) {
      const url = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
      await page.goto(`data:text/html,<style>*{margin:0}</style><img src="${url}" width="${size}" height="${size}">`);
      await page.screenshot(path.join(dir, `${name}-${size}.png`), { x: 0, y: 0, width: size, height: size });
    }
  }
  console.log(`wrote ${dir}{icon,idle}-{16,32,48,128}.png`);
} finally {
  await browser.close();
}
