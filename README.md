# filebridge

Attach local files to web pages by typing a path instead of clicking through
the OS file dialog. A small Node server serves one folder on `127.0.0.1`; a
Chrome extension replaces file dialogs with a path picker and hands the bytes
to the page.

It also gives page scripts (and agents driving the browser) a
`window.filebridge` API for attaching or reading files of any size. Claude in
Chrome's `file_upload` stops at 50 MB per file; filebridge streams large files
in chunks, so a 120 MB video uploads the same way a 2 KB text file does.

```
 terminal                          Chrome
 ┌──────────────────────┐          ┌──────────────── extension ────────────────┐
 │ filebridge --root A  │ :8765 ◄──┤ background  finds servers, holds tokens,  │
 │ filebridge --root B  │ :8766 ◄──┤             streams files in 4 MB chunks  │
 │ …up to 20 at once    │          │ picker      replaces <input type=file>    │
 └──────────────────────┘          │ page API    window.filebridge             │
                                   └───────────────────────────────────────────┘
```

Requires Node 20.11+ and Chrome 116+. No npm dependencies.

## Quick start

```bash
npm link            # puts `filebridge` on your PATH (or run node backend/cli.js)
filebridge --root ~/Pictures
```

The server prints its port and a token like `482-913`. Then:

1. Load the extension: `chrome://extensions` → Developer mode → **Load unpacked** → pick `extension/`.
2. Click the filebridge toolbar icon, paste the token, press **Unlock**.
3. Click any file input on any page. The picker opens; type a path such as
   `~/Pictures/cat.png` (or `cat.png`, relative to the served folder) and press **Attach**.

**Use the system dialog** in the picker falls back to Chrome's own dialog. The
popup's checkbox turns interception off entirely.

## Servers

Run as many as you like, one per folder. Each takes the first free port in
**8765–8784**, and starting one never disturbs another.

```bash
filebridge --root ~/work/site-a
filebridge --root ~/work/assets --automation --idle 30m
filebridge list                 # port, pid, root, idle time left
filebridge stop 8766            # or: filebridge stop --all
```

| Option | Meaning |
|---|---|
| `--root DIR` | Folder to serve. Every path must resolve inside it, symlinks included. Required. |
| `--automation` | Let page scripts use `window.filebridge` once they call `unlock(token)`. |
| `--idle DURATION` | Stop after this long without file activity. Default `10m`. Accepts `90`, `90s`, `10m`, `1h30m`. |
| `--exit-with-parent` | Also stop when the process that started this one exits (useful from scripts and agents). |
| `--token DIGITS` | Fixed 4–12 digit token instead of a random 6-digit one. The extension re-unlocks a restarted server with the same root and token by itself. |
| `--port PORT` | A specific port in the range instead of the first free one. |

A server always ends itself: after the idle timeout (status polls do not count
as activity; a download in progress does), from the popup's **Stop** button,
from `filebridge stop`, or on Ctrl-C.

## The extension

- **Toolbar badge**: the number of running servers. Dark when all are unlocked, yellow when one still needs a token.
- **Popup**: one row per server, with its folder, port, idle timeout and a Stop button; a token field; the interception switch.
- **Picker**: opens when a page opens a file dialog after a click. It shows which served folder a path falls in, warns when a file doesn't match the input's `accept`, and lists the served folders as shortcuts. Multiple-file inputs collect files in a basket first.
- **Drop mode**: **Ctrl/Cmd+Shift+F** opens the picker in drop mode and drops the files onto the element under the mouse, for sites with a dropzone and no file input.

Tokens are only ever typed into the popup, never into a page, where page
scripts could read the keystrokes.

## Automation: `window.filebridge`

Start the server with `--automation`; its banner prints the snippet to paste.
Once per page load:

```js
await window.filebridge.unlock("482-913")
```

| Call | Returns |
|---|---|
| `status()` | `{unlocked, root, port}`. Works before unlock. |
| `unlock(token)` | Binds this page to the server that printed `token`. Refused for a server without `--automation`. |
| `stat(path)` | `{exists, isDir, name, path, size, type, mtime}` |
| `list(dir?, {glob}?)` | `{dir, entries: [{name, isDir, size?}], truncated}`, one level, sorted by name. |
| `file(path)` | A `File`. |
| `read(path)` / `readJSON(path)` / `readBytes(path)` | Text, parsed JSON, or an `ArrayBuffer`. |
| `attach(target, paths)` | Sets the files of one `<input type=file>` and fires `input` and `change`. |
| `attachMany([[target, paths], …])` | Several inputs, one batch of reads. `[{ok, files} \| {ok:false, error}]`. |
| `drop(target, paths)` | Synthesizes a drag-and-drop of the files onto any element. |

`target` is a CSS selector, an element, or a number: the index into
`document.querySelectorAll('input[type=file]')`. `paths` is a string or an
array, absolute, `~/…`, or relative to the root.

```js
const { entries } = await filebridge.list("shots/en", { glob: "*.png" })
await filebridge.attachMany(entries.map((e, i) => [i, `shots/en/${e.name}`]))

await filebridge.attach("#video", "renders/final.mp4")        // no 50 MB cap
const config = await filebridge.readJSON("data/locales.json") // past a strict CSP
```

Each call resolves after the page has received the files, so the page's
framework has already seen the change when `await` returns.

## For AI agents

[`skills/filebridge/SKILL.md`](skills/filebridge/SKILL.md) is a step-by-step
guide for an agent driving Chrome: when to use filebridge instead of
`file_upload`, how to start a server and unlock a page, the API, and what each
error means. It uses the Agent Skills format, so Claude Code can load it as a
skill:

```bash
ln -s "$PWD/skills/filebridge" ~/.claude/skills/filebridge
```

Other agents can read the same file as plain Markdown.

## Security model

- Servers listen on `127.0.0.1` only and reject any `Host` header other than
  `127.0.0.1:PORT` or `localhost:PORT` (DNS rebinding), and any `Origin` other
  than a Chrome extension. Web pages cannot reach a server directly.
- Every file endpoint needs the token. Wrong tokens are limited to 10 a minute.
- Paths are checked twice: as typed, then after resolving symlinks. A path
  outside the root gets the same answer whether or not it exists.
- Without `--automation`, only you can read files, through the picker. With
  it, any script on a page that calls `unlock` with the right token can read
  everything under the root while the server runs. Point `--root` at the folder
  you need, not your home directory, and let the idle timeout end it.
- The extension keeps tokens in session storage (cleared when Chrome quits)
  where pages cannot read them. Every file read is logged in the server's
  terminal.
- Content scripts run in the top frame only; file inputs inside iframes are not
  intercepted.

## Development

```bash
npm test            # backend unit tests (node:test)
npm run e2e         # real headless Chrome + extension + 3 servers; add -- --headed to watch
npm run icons       # re-render extension/icons/*.png from icon.svg
```

`testpage/` has eight upload slots, a multiple-file input and a dropzone, and
logs every event it gets. Serve it over http (content scripts don't run on
`file://`):

```bash
python3 -m http.server 8931 --directory testpage
filebridge --root testpage/fixtures --automation
```

After editing extension code, press reload on the filebridge card in
`chrome://extensions` and reload the page.
