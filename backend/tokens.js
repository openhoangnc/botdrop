// Tokens are short, OTP-style digit strings ("123-456") so a person can read
// one off a terminal and paste it. Six digits is enough here: the daemon only
// listens on loopback, web pages cannot reach it at all (see server.js), and
// wrong guesses are rate-limited per daemon.

import { createHash, randomInt, timingSafeEqual } from "node:crypto";

/** A fresh random 6-digit token, e.g. "042917". */
export function newToken() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** Keep only digits, so "123-456", "123 456" and "123456" are the same token. */
export function normalizeToken(value) {
  return String(value ?? "").replace(/\D+/g, "");
}

/** "123456" → "123-456". Other lengths are shown as they are. */
export function displayToken(token) {
  return token.length === 6 ? `${token.slice(0, 3)}-${token.slice(3)}` : token;
}

/** Constant-time comparison; hashing first makes the lengths equal. */
export function tokensEqual(a, b) {
  const digest = (s) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}
