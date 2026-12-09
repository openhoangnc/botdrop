// Many daemons can run at once. Each takes the first free port in a fixed
// range, and the extension (and `filebridge list`) find them by probing that
// range for /hello. Keep PORT_FIRST and PORT_COUNT in sync with
// extension/background.js; backend/test/sync.test.js fails when they drift.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const PORT_FIRST = 8765;
export const PORT_COUNT = 20;
export const PORT_LAST = PORT_FIRST + PORT_COUNT - 1;

export const allPorts = () => Array.from({ length: PORT_COUNT }, (_, i) => PORT_FIRST + i);
export const inRange = (port) => Number.isInteger(port) && port >= PORT_FIRST && port <= PORT_LAST;

/** Bind to 127.0.0.1:port. Resolves true when bound, false when the port is taken. */
export function tryListen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      cleanup();
      if (err.code === "EADDRINUSE" || err.code === "EACCES") resolve(false);
      else reject(err);
    };
    const onListening = () => {
      cleanup();
      resolve(true);
    };
    const cleanup = () => {
      server.off("error", onError);
      server.off("listening", onListening);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    // Loopback only. Never 0.0.0.0: this hands out local file contents.
    server.listen(port, "127.0.0.1");
  });
}

/** Listen on `port` if given, else on the first free port in the range. Returns the port. */
export async function listenInRange(server, port) {
  if (port !== undefined) {
    if (!inRange(port)) {
      throw new Error(`--port must be between ${PORT_FIRST} and ${PORT_LAST}, the range the extension scans`);
    }
    if (await tryListen(server, port)) return port;
    throw new Error(`port ${port} is already in use`);
  }
  for (const p of allPorts()) {
    if (await tryListen(server, p)) return p;
  }
  throw new Error(`ports ${PORT_FIRST}-${PORT_LAST} are all in use; stop a server with \`filebridge stop\``);
}

/** Every filebridge daemon answering in the range, as /hello describes itself. */
export async function discover({ timeoutMs = 800 } = {}) {
  const found = await Promise.all(allPorts().map((port) => hello(port, timeoutMs)));
  return found.filter(Boolean);
}

export async function hello(port, timeoutMs = 800) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/hello`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = await res.json();
    return body?.app === "filebridge" && body.port === port ? body : null;
  } catch {
    return null;
  }
}

/**
 * Stop the daemon described by `info` (a /hello body) with SIGTERM and wait
 * for its port to close. The pid comes from the daemon itself, so it is first
 * checked against the process the kernel says is listening on that port:
 * whatever sits on the port is never trusted to name a process to kill.
 */
export async function stopDaemon(info, { timeoutMs = 4000 } = {}) {
  const listener = await listenerPid(info.port);
  if (listener === null) {
    throw new Error(`cannot confirm who listens on port ${info.port} (lsof failed); kill pid ${info.pid} yourself`);
  }
  if (listener !== info.pid) {
    throw new Error(`port ${info.port} is held by pid ${listener}, not the pid ${info.pid} it reports; not killing anything`);
  }
  process.kill(info.pid, "SIGTERM");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await hello(info.port, 300))) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`pid ${info.pid} is still serving port ${info.port}`);
}

const execFileP = promisify(execFile);

async function listenerPid(port) {
  try {
    const { stdout } = await execFileP("lsof", ["-nP", `-iTCP@127.0.0.1:${port}`, "-sTCP:LISTEN", "-t"]);
    const pid = Number.parseInt(stdout.trim().split(/\s+/)[0], 10);
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}
