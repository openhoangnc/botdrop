import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDuration, humanSize, parseDuration } from "../format.js";
import { displayToken, newToken, normalizeToken, tokensEqual } from "../tokens.js";

test("parseDuration", () => {
  assert.equal(parseDuration("90"), 90_000);
  assert.equal(parseDuration("90s"), 90_000);
  assert.equal(parseDuration("10m"), 600_000);
  assert.equal(parseDuration("1h30m"), 5_400_000);
  assert.equal(parseDuration("1500ms"), 1500);
  assert.equal(parseDuration("2.5s"), 2500);
  for (const bad of ["", "abc", "10x", "m", "500ms", "0"]) assert.throws(() => parseDuration(bad), bad);
});

test("formatDuration", () => {
  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(59_000), "59s");
  assert.equal(formatDuration(61_000), "1m01s");
  assert.equal(formatDuration(600_000), "10m");
  assert.equal(formatDuration(5_400_000), "1h30m");
  assert.equal(formatDuration(7_200_000), "2h");
});

test("humanSize", () => {
  assert.equal(humanSize(5), "5 B");
  assert.equal(humanSize(1536), "1.5 KB");
  assert.equal(humanSize(150 * 1024 * 1024), "150.0 MB");
});

test("tokens", () => {
  const t = newToken();
  assert.match(t, /^\d{6}$/);
  assert.equal(normalizeToken("123-456"), "123456");
  assert.equal(normalizeToken(" 123 456 "), "123456");
  assert.equal(displayToken("123456"), "123-456");
  assert.equal(displayToken("1234"), "1234");
  assert.equal(tokensEqual("123456", "123456"), true);
  assert.equal(tokensEqual("123456", "1234567"), false);
});
