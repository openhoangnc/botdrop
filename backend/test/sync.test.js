// The backend and the extension share a few constants by convention, not by
// import (the extension has no build step). This test keeps them in step.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { PORT_COUNT, PORT_FIRST } from "../ports.js";
import { VERSION } from "../server.js";

const repo = new URL("../../", import.meta.url);
const read = (rel) => fs.readFileSync(new URL(rel, repo), "utf8");
const constant = (src, name) => src.match(new RegExp(`const ${name} = "?([\\w.]+)"?;`))?.[1];

test("extension scans the same port range the backend binds", () => {
  const bg = read("extension/background.js");
  assert.equal(Number(constant(bg, "PORT_FIRST")), PORT_FIRST);
  assert.equal(Number(constant(bg, "PORT_COUNT")), PORT_COUNT);
});

test("extension host permissions cover exactly the port range", () => {
  const { host_permissions } = JSON.parse(read("extension/manifest.json"));
  const want = Array.from({ length: PORT_COUNT }, (_, i) => `http://127.0.0.1:${PORT_FIRST + i}/*`);
  assert.deepEqual(host_permissions, want);
});

test("version matches in package.json, server, manifest and page API", () => {
  assert.equal(JSON.parse(read("package.json")).version, VERSION);
  assert.equal(JSON.parse(read("extension/manifest.json")).version, VERSION);
  assert.equal(constant(read("extension/content/page.js"), "VERSION"), VERSION);
});
