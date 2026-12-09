---
name: filebridge
description: Put local files into a web page from a browser-automation session. Covers file inputs (including hidden, multiple and many-slot forms), dropzones, and reading local data into a page past a strict CSP. Use when an agent driving Chrome needs to upload or attach a file, especially one over 50 MB (the limit of Claude in Chrome's file_upload), many files at once, or a file into a dropzone with no input.
---

# filebridge for agents

filebridge has two parts:

- a local server (`filebridge`) that serves one folder on 127.0.0.1;
- a Chrome extension that gives every page a `window.filebridge` API.

You start the server, unlock the page with the server's token, and call
`attach`, `drop` or `read` from page JavaScript. File bytes go from disk to the
page in 4 MB chunks, so size is limited by browser memory, not by a message cap.
A 120 MB file takes about a second.

## When to use it

| Situation | Use |
|---|---|
| One small file (under 50 MB) into a visible input, with Claude in Chrome available | `file_upload` is enough |
| A file over 50 MB | filebridge |
| Many inputs at once (a row of upload slots) | filebridge `attachMany`, one call |
| A dropzone with no `<input type=file>` | filebridge `drop` |
| Bulk local data into a page whose CSP blocks eval or pasting | filebridge `readJSON` / `read` |

## What must already be true

1. **The extension is loaded in the browser you drive.** You cannot install it
   yourself. To check, run `typeof window.filebridge` in the page. `"object"`
   means it is there. `"undefined"` means it is missing or inactive on this tab.
   Ask the user to load `extension/` from the filebridge repo at
   `chrome://extensions` (Developer mode, then Load unpacked) and reload the tab.
2. **Your JavaScript runs in the page's main world**, where the page's own
   scripts run. A tool that evaluates in an isolated world will not see
   `window.filebridge`.
3. **The page is http(s)**, top frame. Content scripts do not run on `file://`,
   `chrome://` pages or the Chrome Web Store, and inputs inside iframes are out of reach.

## Steps

### 1. Start a server for the folder that holds the files

Serve the smallest folder that contains what you need, not the home
directory. Pin a random token so you don't have to parse the output:

```bash
TOKEN=$(node -p 'crypto.randomInt(100000, 1000000)')
filebridge --root /path/to/folder --automation --token "$TOKEN" --idle 15m \
  > /tmp/filebridge-$TOKEN.log 2>&1 &
```

- Run it in the background. It keeps running until it is stopped or goes idle.
- If `filebridge` is not on PATH, run `node <repo>/backend/cli.js` with the same arguments.
- `--automation` is required, because without it pages cannot unlock the server.
- Each server stops after `--idle` without file activity (default `10m`). Set it
  longer than the gaps in your task.
- Don't add `--exit-with-parent` when a one-shot shell launches the server. The
  server would stop as soon as that shell exits.
- Several servers can run at once, on ports 8765–8784, one per folder. Starting
  one never affects another.

Check that it is up:

```bash
filebridge list            # PORT  PID  AUTOMATION  STOPS IN  ROOT
filebridge list --json     # same, machine-readable
```

### 2. Unlock the page (once per page load)

```js
await window.filebridge.unlock("123456")   // the token; "123-456" works too
// → { unlocked: true, root: "/path/to/folder", port: 8765 }
```

The unlock binds this tab to the server that owns the token and lasts until
the page reloads or navigates. Unlock again after any navigation.
`await window.filebridge.status()` reports `{unlocked, root, port}` at any time.

### 3. Do the work

Paths may be absolute, `~/…`, or relative to the server's root. Every path
must resolve inside the root.

```js
const fb = window.filebridge

// One input. target: CSS selector, element, or index among input[type=file].
await fb.attach("#video", "renders/final.mp4")
await fb.attach('input[name="photos"]', ["a.jpg", "b.jpg"])   // input must have `multiple`

// Many inputs, one call. Returns [{ok:true, files}] or [{ok:false, error}] per pair.
const res = await fb.attachMany([[0, "shots/00.png"], [1, "shots/01.png"], ["#cv", "cv.pdf"]])
if (!res.every(r => r.ok)) throw new Error(JSON.stringify(res))

// Discover files first.
const { entries } = await fb.list("shots", { glob: "*.png" })   // one level, sorted
await fb.attachMany(entries.filter(e => !e.isDir).map((e, i) => [i, `shots/${e.name}`]))

// Dropzone without an input: synthesizes dragenter/dragover/drop.
await fb.drop("#dropzone", ["a.png", "b.png"])

// Read data into the page.
const data = await fb.readJSON("data/locales.json")
const text = await fb.read("notes.md")
const buf  = await fb.readBytes("model.bin")
const file = await fb.file("doc.pdf")         // a File object

// Check before acting.
await fb.stat("renders/final.mp4")   // {exists, isDir, name, path, size, type, mtime}
```

`attach`, `attachMany` and `drop` resolve after the page's `input` and `change`
events (or drop events) have fired, so the page's framework has seen the files
when `await` returns. Verify the result the way a user would: look for the
file name, a preview or an upload progress bar in the page.

### 4. Stop the server when done

```bash
filebridge stop 8765       # or: filebridge stop --all
```

If you forget, it stops by itself after the idle timeout.

## Errors and what to do

| Message contains | Fix |
|---|---|
| `locked: call await window.filebridge.unlock(...)` | Unlock first. The page probably reloaded. |
| `that server was started without --automation` | Restart the server with `--automation`. |
| `no filebridge server is running` | Start one (step 1). |
| `no running filebridge server accepted that token` | Wrong token. Check `filebridge list` and the log file. |
| `the server refused the token` | The server restarted with a new token. Restart it with the same `--token`, or unlock with the new one. |
| `permission denied` | The OS won't let the server read that file. |
| `too many wrong tokens` | Wait one minute. The limit is 10 wrong tokens per minute. |
| `the server this page unlocked has stopped` | It went idle or was stopped. Start it again with the same `--token`, then `unlock` again. |
| `is outside the served folder` | The path resolves outside `--root`, possibly through a symlink. Serve a folder that contains it. |
| `no such file` | Check the path with `stat` or `list`. |
| `that input takes one file` | The input has no `multiple`. Pass one path. |
| `no file input at index N`, `nothing matches` | Wrong target. Count `document.querySelectorAll('input[type=file]')`. |
| `the extension is not active on this page; reload it`, `filebridge was updated; reload this page` | Reload the tab, then unlock again. |

## Things to know

- `attach` sets files on disabled and hidden inputs too. If the page disables
  an input on purpose, respect that.
- Page JavaScript that knows the token can read anything under the root while
  the server runs. Keep the root narrow and stop the server afterwards.
- Every file read is logged in the server's output, which is your log file
  from step 1.
- A human can use the same server without scripting. They paste the token into
  the filebridge toolbar popup, and clicking a file input then opens a path picker.
