import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { PathError, isWithin, resolveWithin } from "../paths.js";
import { tempRoot, write } from "./helpers.js";

test("resolveWithin keeps every path inside root", async (t) => {
  const root = tempRoot(t);
  const home = tempRoot(t, "fb-home-");
  write(path.join(root, "a.txt"), "hello");
  write(path.join(root, "sub", "b.txt"), "world");

  // An "outside" tree, plus links from inside root that point into it.
  const outside = tempRoot(t, "fb-outside-");
  write(path.join(outside, "secret.txt"), "TOP SECRET");
  fs.symlinkSync(outside, path.join(root, "escape"));
  fs.symlinkSync(outside, path.join(root, "sub", "toevil"));
  // A link that stays inside root is fine.
  fs.symlinkSync(path.join(root, "a.txt"), path.join(root, "alias.txt"));

  // A sibling sharing root's name as a string prefix.
  const sibling = `${root}-evil`;
  fs.mkdirSync(sibling);
  write(path.join(sibling, "x.txt"), "x");
  t.after(() => fs.rmSync(sibling, { recursive: true, force: true }));

  // The home dir for "~" is configurable; put root inside it for the ~ cases.
  const homeRoot = path.join(home, "proj");
  write(path.join(homeRoot, "c.txt"), "c");

  const cases = [
    // [input, expected path or PathError code, root override]
    ["", root],
    [".", root],
    ["a.txt", path.join(root, "a.txt")],
    ["sub/b.txt", path.join(root, "sub", "b.txt")],
    ["./sub/../a.txt", path.join(root, "a.txt")],
    [path.join(root, "a.txt"), path.join(root, "a.txt")],
    [root, root],
    ["alias.txt", path.join(root, "a.txt")],
    // Climbing out and back in by root's own name lands inside: allowed.
    [`../${path.basename(root)}/a.txt`, path.join(root, "a.txt")],

    ["../a.txt", "outside"],
    ["../../../../etc/passwd", "outside"],
    ["sub/../../a.txt", "outside"],
    ["/etc/passwd", "outside"],
    ["/definitely/not/here.txt", "outside"], // missing AND outside: still "outside"
    [path.join(sibling, "x.txt"), "outside"],
    ["escape", "outside"],
    ["escape/secret.txt", "outside"],
    [path.join(root, "escape", "secret.txt"), "outside"],
    ["sub/toevil/secret.txt", "outside"],

    ["a\0.txt", "invalid"],
    ["sub\0/b.txt", "invalid"],

    ["nope.txt", "missing"],
    ["sub/nope/deeper.txt", "missing"],

    ["~/proj/c.txt", path.join(homeRoot, "c.txt"), homeRoot],
    ["~", "outside", homeRoot],
    ["~/elsewhere.txt", "outside", homeRoot],
  ];

  for (const [input, want, rootOverride] of cases) {
    const r = rootOverride ?? root;
    const label = JSON.stringify(input);
    if (want === "outside" || want === "invalid" || want === "missing") {
      await assert.rejects(resolveWithin(r, input, { home }), (err) => {
        assert.ok(err instanceof PathError, `${label}: not a PathError: ${err}`);
        assert.equal(err.code, want, `${label}: got ${err.code}, want ${want}`);
        return true;
      });
    } else {
      const got = await resolveWithin(r, input, { home });
      assert.equal(got, want, label);
      assert.ok(isWithin(r, got), `${label} escaped root`);
    }
  }
});

test("an absolute path that aliases into root is allowed", async (t) => {
  // /tmp is a symlink to /private/tmp on macOS; mimic that with our own link.
  const root = tempRoot(t);
  write(path.join(root, "a.txt"), "hello");
  const linkParent = tempRoot(t, "fb-link-");
  const alias = path.join(linkParent, "alias");
  fs.symlinkSync(root, alias);
  assert.equal(await resolveWithin(root, path.join(alias, "a.txt")), path.join(root, "a.txt"));
});

test("isWithin guards the sibling-prefix case", () => {
  assert.equal(isWithin("/root", "/root"), true);
  assert.equal(isWithin("/root", "/root/sub"), true);
  assert.equal(isWithin("/root", "/root/a/b"), true);
  assert.equal(isWithin("/root", "/root-evil"), false);
  assert.equal(isWithin("/root", "/root-evil/x"), false);
  assert.equal(isWithin("/root", "/rootx"), false);
  assert.equal(isWithin("/root", "/"), false);
  assert.equal(isWithin("/", "/anything"), true);
});
