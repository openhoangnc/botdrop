# botdrop

[![npm](https://img.shields.io/npm/v/botdrop)](https://www.npmjs.com/package/botdrop)
[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/immnjoomoncmjhnelpehjlmjgpbgjdmi?label=chrome%20web%20store)](https://chromewebstore.google.com/detail/botdrop/immnjoomoncmjhnelpehjlmjgpbgjdmi)
[![license](https://img.shields.io/npm/l/botdrop)](LICENSE)

![botdrop: local files into web pages, for AI agents and scripts](.github/social-preview.png)

Let AI browser agents and scripts attach local files to web pages, at any
size, without the OS file dialog.

I built botdrop because the Claude in Chrome extension cannot upload more than
about 10 MB of files in one call.

botdrop is a small Node server that serves one folder on `127.0.0.1`, plus a
Chrome extension. Page scripts get a `window.botdrop` API: `attach`,
`attachMany`, `drop`, `read`. People get a path picker in place of the file
dialog. Claude in Chrome's `file_upload` stops at about 10 MB per call, all
files in the call counted together; botdrop streams files in 4 MB chunks,
so a 120 MB video uploads the same way a 2 KB text file does.

```
 terminal                         Chrome
 ┌─────────────────────┐          ┌──────────────── extension ────────────────┐
 │ botdrop --root A    │ :8765 ◄──┤ background  finds servers, holds tokens,  │
 │ botdrop --root B    │ :8766 ◄──┤             streams files in 4 MB chunks  │
 │ …up to 20 at once   │          │ picker      replaces <input type=file>    │
 └─────────────────────┘          │ page API    window.botdrop                │
                                  └───────────────────────────────────────────┘
```

Requires Node 20.11+ and Chrome 116+. No npm dependencies.

## Install

```bash
npx botdrop --root ~/Pictures        # run without installing
npm install -g botdrop               # or install the `botdrop` command
```

Install the extension from the
[Chrome Web Store](https://chromewebstore.google.com/detail/botdrop/immnjoomoncmjhnelpehjlmjgpbgjdmi).
To run it from source instead, clone this repo, open `chrome://extensions`,
turn on Developer mode, press **Load unpacked** and pick `extension/`.

## Quick start

```bash
botdrop --root ~/Pictures
```

The server prints its port and a token like `482-913`. Then:

1. Click the botdrop toolbar icon, paste the token, press **Unlock**.
2. Click any file input on any page. The picker opens; type a path such as
   `~/Pictures/cat.png` (or `cat.png`, relative to the served folder) and press **Attach**.

**Use the system dialog** in the picker falls back to Chrome's own dialog. The
popup's checkbox turns interception off entirely.

## Servers

Run as many as you like, one per folder. Each takes the first free port in
**8765–8784**, and starting one never disturbs another.

```bash
botdrop --root ~/work/site-a
botdrop --root ~/work/assets --automation --idle 30m
botdrop list                 # port, pid, root, idle time left
botdrop stop 8766            # or: botdrop stop --all
```

| Option | Meaning |
|---|---|
| `--root DIR` | Folder to serve. Every path must resolve inside it, symlinks included. Required. |
| `--automation` | Let page scripts use `window.botdrop` once they call `unlock(token)`. |
| `--idle DURATION` | Stop after this long without file activity. Default `10m`. Accepts `90`, `90s`, `10m`, `1h30m`. |
| `--exit-with-parent` | Also stop when the process that started this one exits (useful from scripts and agents). |
| `--token DIGITS` | Fixed 4–12 digit token instead of a random 6-digit one. The extension re-unlocks a restarted server with the same root and token by itself. |
| `--port PORT` | A specific port in the range instead of the first free one. |

A server always ends itself: after the idle timeout (status polls do not count
as activity; a download in progress does), from the popup's **Stop** button,
from `botdrop stop`, or on Ctrl-C.

## The extension

- **Toolbar badge**: the number of running servers. Dark when all are unlocked, yellow when one still needs a token.
- **Popup**: one row per server, with its folder, port, idle timeout and a Stop button; a token field; the interception switch.
- **Picker**: opens when a page opens a file dialog after a click. It shows which served folder a path falls in, warns when a file doesn't match the input's `accept`, and lists the served folders as shortcuts. Multiple-file inputs collect files in a basket first.
- **Drop mode**: **Ctrl/Cmd+Shift+F** opens the picker in drop mode and drops the files onto the element under the mouse, for sites with a dropzone and no file input.

Tokens are only ever typed into the popup, never into a page, where page
scripts could read the keystrokes.

## Automation: `window.botdrop`

Start the server with `--automation`; its banner prints the snippet to paste.
Once per page load:

```js
await window.botdrop.unlock("482-913")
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
| `frame(iframe)` | `attach`, `attachMany`, `drop` (and `frame` for nesting) inside an iframe, cross-origin ones included, with this page's unlock. |

`target` is a CSS selector, an element, or a number: the index into
`document.querySelectorAll('input[type=file]')`. `paths` is a string or an
array, absolute, `~/…`, or relative to the root.

```js
const { entries } = await botdrop.list("shots/en", { glob: "*.png" })
await botdrop.attachMany(entries.map((e, i) => [i, `shots/en/${e.name}`]))

await botdrop.attach("#video", "renders/final.mp4")        // no size cap
const config = await botdrop.readJSON("data/locales.json") // past a strict CSP
```

Each call resolves after the page has received the files, so the page's
framework has already seen the change when `await` returns.

## For AI agents

[`skills/botdrop/SKILL.md`](skills/botdrop/SKILL.md) is a step-by-step
guide for an agent driving Chrome: when to use botdrop instead of
`file_upload`, how to start a server and unlock a page, the API, and what each
error means. It uses the Agent Skills format, so Claude Code can load it as a
skill. The npm package includes it:

```bash
npm install -g botdrop
ln -s "$(npm root -g)/botdrop/skills/botdrop" ~/.claude/skills/botdrop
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
- Content scripts run in every frame. A click on a file input inside an iframe
  opens the picker in the top frame, which names the iframe's site when it
  differs from the page's. `frame()` sends files into an iframe without
  unlocking it: scripts in the iframe cannot read anything themselves.

## Development

```bash
npm test            # backend unit tests (node:test)
npm run e2e         # real headless Chrome + extension + 3 servers; add -- --headed to watch
npm run icons       # re-render extension/icons/*.png from icon.svg
npm run pack:extension   # dist/botdrop-extension-<version>.zip for the Web Store
```

`testpage/` has eight upload slots, a multiple-file input, a dropzone and two
copies of `frame.html` in iframes, one same-origin and one cross-origin. It logs
every event it gets. Serve it over http (content scripts don't run on
`file://`):

```bash
python3 -m http.server 8931 --directory testpage
node backend/cli.js --root testpage/fixtures --automation
```

After editing extension code, press reload on the botdrop card in
`chrome://extensions` and reload the page.

## License

MIT. See [PRIVACY.md](PRIVACY.md) for what the extension does with data.
