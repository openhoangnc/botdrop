// Every daemon ends itself; nothing else needs to clean up after it. It stops:
//   - after `idleMs` with no file activity (always on; see Daemon.isIdle),
//   - when the process that started it exits (opt-in, --exit-with-parent),
//   - on SIGINT, SIGTERM or SIGHUP (Ctrl-C, `filebridge stop`, closed terminal),
//   - when the extension's Stop button calls POST /shutdown (wired in cli.js).
//
// Starting a new daemon never stops another one: each serves its own folder
// with its own token until one of the above happens to it.

import { formatDuration } from "./format.js";

/**
 * @param {object} opts
 * @param {import("./server.js").Daemon} opts.daemon
 * @param {boolean} [opts.exitWithParent]
 * @param {(reason: string) => void} opts.stop must be idempotent
 */
export function superviseExit({ daemon, exitWithParent = false, stop }) {
  // Check often enough to stop within ~25% of the window, but at most every 30s.
  const every = Math.min(30_000, Math.max(250, Math.floor(daemon.idleMs / 4)));
  setInterval(() => {
    if (daemon.isIdle()) stop(`no file activity for ${formatDuration(daemon.idleMs)}`);
  }, every).unref();

  if (exitWithParent) {
    // When the parent exits, the daemon is re-parented (to launchd/init or a
    // subreaper), so a changed ppid means the parent is gone. A daemon that
    // launchd started directly (ppid 1) has no parent to outlive.
    const parent = process.ppid;
    if (parent > 1) {
      setInterval(() => {
        if (process.ppid !== parent) stop("the process that started it exited");
      }, 1000).unref();
    }
  }

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => stop(`received ${signal}`));
  }
}
