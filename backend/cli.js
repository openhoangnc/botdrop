#!/usr/bin/env node
// filebridge: serve one folder to the filebridge Chrome extension.
// Run `filebridge help` for usage. See README.md for the security model.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";
import { formatDuration, parseDuration } from "./format.js";
import { superviseExit } from "./lifecycle.js";
import { expandHome } from "./paths.js";
import { PORT_FIRST, PORT_LAST, discover, listenInRange, stopDaemon } from "./ports.js";
import { Daemon, VERSION } from "./server.js";
import { displayToken, newToken, normalizeToken } from "./tokens.js";

const USAGE = `filebridge ${VERSION}: serve a folder to the filebridge Chrome extension

Usage
  filebridge --root DIR [options]    start a server (any number can run at once)
  filebridge list [--json]           show the servers that are running
  filebridge stop PORT... | --all    stop servers
  filebridge version

Options
  --root DIR           folder to serve; every path must resolve inside it (required)
  --automation         let page scripts use window.filebridge after unlock(token)
  --idle DURATION      stop after this long without file activity (default 10m)
  --exit-with-parent   also stop when the process that started this one exits
  --token DIGITS       use this token (4-12 digits) instead of a random one
  --port PORT          use this port (${PORT_FIRST}-${PORT_LAST}) instead of the first free one

A server always stops by itself: after --idle without file activity, from the
extension's Stop button, or on Ctrl-C.
`;

class UsageError extends Error {}

main(process.argv.slice(2)).catch((err) => {
  console.error(`filebridge: ${err.message}`);
  if (err instanceof UsageError) console.error("Run `filebridge help` for usage.");
  process.exit(err instanceof UsageError ? 2 : 1);
});

async function main(argv) {
  const [command, ...rest] = argv;
  switch (command) {
    case "list":
    case "ls":
      return list(rest);
    case "stop":
      return stop(rest);
    case "help":
    case "-h":
    case "--help":
      return void process.stdout.write(USAGE);
    case "version":
    case "-v":
    case "--version":
      return void console.log(VERSION);
    case "serve":
      return serve(rest);
    default:
      return serve(argv);
  }
}

// ---------------------------------------------------------------------------
// serve

async function serve(argv) {
  const values = parse(argv, {
    root: { type: "string" },
    automation: { type: "boolean", default: false },
    idle: { type: "string", default: "10m" },
    "exit-with-parent": { type: "boolean", default: false },
    token: { type: "string" },
    port: { type: "string" },
  });
  if (!values.root) throw new UsageError("--root is required");

  const root = canonicalRoot(values.root);
  const token = values.token === undefined ? newToken() : pinnedToken(values.token);
  const idleMs = wrapUsage(() => parseDuration(values.idle));
  const port = values.port === undefined ? undefined : parsePort(values.port);

  let stopping = false;
  const daemon = new Daemon({
    root,
    token,
    id: randomBytes(4).toString("hex"),
    automation: values.automation,
    idleMs,
    log: (line) => log(daemon.port, line),
    onShutdown: (reason) => shutdown(reason),
  });
  const server = http.createServer(daemon.handle);
  server.keepAliveTimeout = 5000;

  daemon.port = await listenInRange(server, port);
  printBanner({ daemon, token, exitWithParent: values["exit-with-parent"] });
  superviseExit({ daemon, exitWithParent: values["exit-with-parent"], stop: shutdown });

  function shutdown(reason) {
    if (stopping) return;
    stopping = true;
    log(daemon.port, `stopping: ${reason}`);
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    // Give a running download a moment to finish, then cut it off.
    setTimeout(() => {
      server.closeAllConnections();
      process.exit(0);
    }, 2000).unref();
  }
}

function printBanner({ daemon, token, exitWithParent }) {
  const shown = displayToken(token);
  const stops = `after ${formatDuration(daemon.idleMs)} without file activity${exitWithParent ? ", or when its parent exits" : ""}`;
  const lines = [
    `filebridge ${VERSION} serving ${daemon.root}`,
    `  url         http://127.0.0.1:${daemon.port} (loopback only)`,
    `  token       ${shown}`,
    daemon.automation
      ? "  automation  on: page scripts may use window.filebridge after unlock"
      : "  automation  off: typed-path picker only (--automation enables window.filebridge)",
    `  stops       ${stops}`,
    "",
  ];
  if (daemon.automation) {
    lines.push(
      "In the page's JS context, once per page load:",
      "",
      `    await window.filebridge.unlock('${shown}')`,
      "    await window.filebridge.attach('input[type=file]', 'path/in/root.png')",
      "",
      "Or paste the token into the filebridge toolbar popup to use the picker.",
    );
  } else {
    lines.push("Unlock it: click the filebridge toolbar button and paste the token.");
  }
  lines.push("File reads are logged below.", "");
  process.stdout.write(lines.join("\n") + "\n");
}

function log(port, line) {
  const time = new Date().toTimeString().slice(0, 8);
  console.log(`${time} :${port} ${line}`);
}

function canonicalRoot(dir) {
  let real;
  try {
    real = fs.realpathSync(path.resolve(expandHome(dir)));
  } catch {
    throw new UsageError(`--root ${dir} does not exist`);
  }
  if (!fs.statSync(real).isDirectory()) throw new UsageError(`--root ${real} is not a folder`);
  return real;
}

function pinnedToken(value) {
  const digits = normalizeToken(value);
  if (!/^[\d\s-]+$/.test(value) || digits.length < 4 || digits.length > 12) {
    throw new UsageError("--token must be 4-12 digits");
  }
  return digits;
}

function parsePort(value) {
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port)) throw new UsageError(`--port ${value} is not a port number`);
  return port;
}

// ---------------------------------------------------------------------------
// list / stop

async function list(argv) {
  const values = parse(argv, { json: { type: "boolean", default: false } });
  const servers = await discover();
  if (values.json) return void console.log(JSON.stringify(servers, null, 2));
  if (!servers.length) {
    return void console.log(`No filebridge server is running (checked 127.0.0.1:${PORT_FIRST}-${PORT_LAST}).`);
  }
  const rows = servers.map((s) => [
    String(s.port),
    String(s.pid),
    s.automation ? "on" : "off",
    formatDuration(s.idleRemaining * 1000),
    s.root,
  ]);
  printTable(["PORT", "PID", "AUTOMATION", "STOPS IN", "ROOT"], rows);
}

async function stop(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { all: { type: "boolean", default: false } },
    allowPositionals: true,
    strict: true,
  });
  if (!values.all && !positionals.length) throw new UsageError("name the ports to stop, or pass --all");

  const servers = await discover();
  const wanted = values.all ? servers.map((s) => s.port) : positionals.map(parsePort);
  if (values.all && !wanted.length) return void console.log("No filebridge server is running.");

  let failed = false;
  for (const port of wanted) {
    const info = servers.find((s) => s.port === port);
    if (!info) {
      console.error(`filebridge: no filebridge server on port ${port}`);
      failed = true;
      continue;
    }
    try {
      await stopDaemon(info);
      console.log(`stopped :${port} ${info.root}`);
    } catch (err) {
      console.error(`filebridge: ${err.message}`);
      failed = true;
    }
  }
  if (failed) process.exitCode = 1;
}

function printTable(head, rows) {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]))).join("  ");
  console.log([line(head), ...rows.map(line)].join("\n"));
}

function parse(argv, options) {
  return wrapUsage(() => parseArgs({ args: argv, options, strict: true })).values;
}

function wrapUsage(fn) {
  try {
    return fn();
  } catch (err) {
    throw new UsageError(err.message);
  }
}
