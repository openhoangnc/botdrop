// Path containment. Every path a client sends must resolve inside --root.
//
// Two checks, in this order:
//   1. Lexical: "~" expands to the daemon user's home, a relative path joins
//      onto root, and the result is normalised ("." and ".." collapse).
//   2. Real: fs.realpath resolves symlinks, and the result must still be
//      inside root. A link inside root that points outside is caught here.
//
// A path that fails the lexical check is answered "outside" whether or not it
// exists, so nothing outside root can be probed for existence. It is still
// resolved, because an absolute path can alias into root (/tmp/x when root is
// /private/tmp); it is let through only when its real path is inside.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export class PathError extends Error {
  /** @param {"invalid" | "outside" | "missing"} code */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** True when `p` is `root` or lives under it. Both must be absolute and normalised. */
export function isWithin(root, p) {
  if (p === root) return true;
  // Compare against "root/" so that /srv/app-evil is not inside /srv/app.
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return p.startsWith(prefix);
}

/** "~" and "~/x" expand to the home directory; anything else is returned as is. */
export function expandHome(input, home = os.homedir()) {
  if (input === "~") return home;
  if (input.startsWith("~/")) return path.join(home, input.slice(2));
  return input;
}

/**
 * Resolve a client-supplied path to a real absolute path inside root.
 *
 * @param {string} root canonical root (already passed through fs.realpath)
 * @param {string} input absolute, relative to root, or starting with "~"
 * @param {{home?: string}} [opts]
 * @returns {Promise<string>}
 * @throws {PathError}
 */
export async function resolveWithin(root, input, opts = {}) {
  const raw = String(input ?? "");
  // A NUL byte cannot be in a real file name and truncates paths at the
  // syscall boundary in surprising ways.
  if (raw.includes("\0")) throw new PathError("invalid", "path contains a NUL byte");

  const candidate = path.resolve(root, expandHome(raw, opts.home));
  const lexicallyInside = isWithin(root, candidate);

  let real;
  try {
    real = await fs.realpath(candidate);
  } catch {
    throw lexicallyInside ? new PathError("missing", "no such file or folder") : outsideRoot();
  }
  if (!isWithin(root, real)) throw outsideRoot();
  return real;
}

function outsideRoot() {
  return new PathError("outside", "outside the served folder");
}
