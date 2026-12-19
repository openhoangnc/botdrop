---
name: botdrop
description: Put local files into a web page from a browser-automation session. Covers file inputs (including hidden, multiple and many-slot forms), dropzones, and reading local data into a page past a strict CSP. Use when an agent driving Chrome needs to upload or attach a file, especially when the files total over 10 MB (Claude in Chrome's file_upload takes about 10 MB per call, all files in the call counted together), many files at once, or a file into a dropzone with no input.
---

# botdrop for agents

botdrop has two parts:

- a local server (`botdrop`) that serves one folder on 127.0.0.1;
- a Chrome extension that gives every page a `window.botdrop` API.

You start the server, unlock the page with the server's token, and call
`attach`, `drop` or `read` from page JavaScript. File bytes go from disk to the
page in 4 MB chunks, so size is limited by browser memory, not by a message cap.
A 120 MB file takes about a second.

## When to use it

| Situation | Use |
|---|---|
| Small files totalling under 10 MB into a visible input, with Claude in Chrome available | `file_upload` is enough (its cap, about 10 MB, is the total of all files in one call) |
| A file over 10 MB, or files that together pass 10 MB | botdrop |
| Many inputs at once (a row of upload slots) | botdrop `attachMany`, one call |
| A dropzone with no `<input type=file>` | botdrop `drop` |
| Bulk local data into a page whose CSP blocks eval or pasting | botdrop `readJSON` / `read` |
| A file input or dropzone inside an iframe, even a cross-origin one | botdrop `frame(iframe).attach` |

## What must already be true

1. **The extension is loaded in the browser you drive.** You cannot install it
   yourself. To check, run `typeof window.botdrop` in the page. `"object"`
   means it is there. `"undefined"` means it is missing or inactive on this tab.
   Ask the user to install the botdrop extension from the Chrome Web Store
   (https://chromewebstore.google.com/detail/botdrop/immnjoomoncmjhnelpehjlmjgpbgjdmi)
   or load `extension/` from https://github.com/openhoangnc/botdrop unpacked at
   `chrome://extensions`, then reload the tab.
2. **Your JavaScript runs in the page's main world**, where the page's own
   scripts run. A tool that evaluates in an isolated world will not see
   `window.botdrop`.
3. **The page is http(s).** Content scripts do not run on `file://`,
   `chrome://` pages or the Chrome Web Store. Run your JavaScript in the top
   frame; reach inputs inside iframes with `frame()` (step 3).

## Steps

### 1. Start a server for the folder that holds the files

Serve the smallest folder that contains what you need, not the home
directory. Pin a random token so you don't have to parse the output:

```bash
TOKEN=$(node -p 'crypto.randomInt(100000, 1000000)')
botdrop --root /path/to/folder --automation --token "$TOKEN" --idle 15m \
  > /tmp/botdrop-$TOKEN.log 2>&1 &
```

- Run it in the background. It keeps running until it is stopped or goes idle.
- If `botdrop` is not on PATH, run `npx botdrop` with the same arguments.
- `--automation` is required, because without it pages cannot unlock the server.
- Each server stops after `--idle` without file activity (default `10m`). Set it
  longer than the gaps in your task.
- Don't add `--exit-with-parent` when a one-shot shell launches the server. The
  server would stop as soon as that shell exits.
- Several servers can run at once, on ports 8765–8784, one per folder. Starting
  one never affects another.

Check that it is up:

```bash
botdrop list            # PORT  PID  AUTOMATION  STOPS IN  ROOT
botdrop list --json     # same, machine-readable
```

### 2. Unlock the page (once per page load)

```js
await window.botdrop.unlock("123456")   // the token; "123-456" works too
// → { unlocked: true, root: "/path/to/folder", port: 8765 }
```

The unlock binds this tab to the server that owns the token and lasts until
the page reloads or navigates. Unlock again after any navigation.
`await window.botdrop.status()` reports `{unlocked, root, port}` at any time.

### 3. Do the work

Paths may be absolute, `~/…`, or relative to the server's root. Every path
must resolve inside the root.

```js
const fb = window.botdrop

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

### Inputs inside iframes

Unlock and call from the top page. `frame(target)` runs `attach`,
`attachMany` and `drop` inside one of its iframes, cross-origin ones included.
`target` is a CSS selector, an `<iframe>` element, or an index into
`document.querySelectorAll('iframe, frame')`. Targets inside the frame are
selectors or indexes in the frame's own document.

```js
await fb.frame("#upload-widget").attach("input[type=file]", "cv.pdf")
await fb.frame(0).attachMany([[0, "a.png"], [1, "b.png"]])
await fb.frame("#outer").frame("iframe.editor").drop(".dropzone", "photo.jpg")   // nested
```

The frame gets only the files; its own scripts stay locked. Passing an element
from inside a frame to `fb.attach` fails with `that element is inside a frame`:
use `frame()` instead.

`attach`, `attachMany` and `drop` resolve after the page's `input` and `change`
events (or drop events) have fired, so the page's framework has seen the files
when `await` returns. Verify the result the way a user would: look for the
file name, a preview or an upload progress bar in the page.

### 4. Stop the server when done

```bash
botdrop stop 8765       # or: botdrop stop --all
```

If you forget, it stops by itself after the idle timeout.

## Errors and what to do

| Message contains | Fix |
|---|---|
| `locked: call await window.botdrop.unlock(...)` | Unlock first. The page probably reloaded. |
| `that server was started without --automation` | Restart the server with `--automation`. |
| `no botdrop server is running` | Start one (step 1). |
| `no running botdrop server accepted that token` | Wrong token. Check `botdrop list` and the log file. |
| `the server refused the token` | The server restarted with a new token. Restart it with the same `--token`, or unlock with the new one. |
| `permission denied` | The OS won't let the server read that file. |
| `too many wrong tokens` | Wait one minute. The limit is 10 wrong tokens per minute. |
| `the server this page unlocked has stopped` | It went idle or was stopped. Start it again with the same `--token`, then `unlock` again. |
| `is outside the served folder` | The path resolves outside `--root`, possibly through a symlink. Serve a folder that contains it. |
| `no such file` | Check the path with `stat` or `list`. |
| `that input takes one file` | The input has no `multiple`. Pass one path. |
| `no file input at index N`, `nothing matches` | Wrong target. Count `document.querySelectorAll('input[type=file]')`. |
| `that element is inside a frame` | Use `botdrop.frame(iframe).attach(...)`. |
| `no frame at index N`, `that element is not an <iframe> or <frame>` | Wrong frame target. Count `document.querySelectorAll('iframe, frame')`. |
| `botdrop is not running in that frame` | The frame is still loading, or Chrome keeps extensions out of it (a `chrome://` page, the Web Store). Wait for it to load and retry. |
| `the extension is not active on this page; reload it`, `botdrop was updated; reload this page` | Reload the tab, then unlock again. |

## Things to know

- `attach` sets files on disabled and hidden inputs too. If the page disables
  an input on purpose, respect that.
- Page JavaScript that knows the token can read anything under the root while
  the server runs. Keep the root narrow and stop the server afterwards.
- Every file read is logged in the server's output, which is your log file
  from step 1.
- A human can use the same server without scripting. They paste the token into
  the botdrop toolbar popup, and clicking a file input then opens a path picker.
