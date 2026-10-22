# filebridge

> **Retired 2026-10-22.** Claude in Chrome's `file_upload` tool covers every job this did, so no
> project or runbook uses filebridge any more. Checked on `testpage/` in real Chrome:
>
> | filebridge | Claude in Chrome |
> |---|---|
> | `attach(target, paths)` | `find` the input, then `file_upload {ref, paths}`. Fires `change`, and works on `multiple` and `display:none` inputs |
> | `attachMany(pairs)` | one `file_upload` item per input inside a single `browser_batch` |
> | `read` / `readJSON` past a strict CSP | `file_upload` into a throwaway `<input type=file>`, then `await input.files[0].text()` (a 60 KB UTF-8 JSON came back intact) |
> | modal for a picker opened by `.click()` | patch `HTMLInputElement.prototype.click`/`showPicker` to park the input in the DOM, click, then `file_upload` |
> | `drop(target, paths)` | no equivalent (`upload_image` drops screenshots only). No runbook used it |
>
> Two differences to keep in mind. `file_upload` **fills a `disabled` input without complaint**
> (filebridge ≥ 0.2.0 refused), so check `disabled` first. And paths must sit inside a folder the
> session may read, at most 10 MB per call.

Attach local files to web pages by typing a path, instead of using the OS file
dialog. macOS + Chrome (MV3).

Two components:

- **`/backend`** — a Go binary that exposes a chosen directory over
  `127.0.0.1` behind a bearer token.
- **`/extension`** — a Chrome MV3 extension that intercepts file pickers,
  presents a path picker (with the token field built in), and injects the bytes
  into the page.

```
  ┌── page ──────────────┐        window.postMessage        ┌── extension ──────┐
  │ <input type=file>    │  MAIN world  ⇄  ISOLATED world   │ service worker    │
  │  ↑ files setter      │  (patches,      (modal UI, RPC    │  (availability,   │
  │  ↑ synth. drop       │   injection,     gate, chrome.*)  │   stat, list,     │
  │  window.filebridge ──┤   the API)                        │   fetch, unlock)  │
  └──────────────────────┘                        │ chrome.runtime │            │
                                                   └────────────────┘  fetch ↓   │
                                                                    127.0.0.1:8765
                                                                     filebridge  │
                                                                     --root DIR  │
```

## Two ways to use it

1. **Typed-path picker** (default) — click any file input, type a path, Attach.
   A human is in the loop and page scripts cannot read anything.
2. **`window.filebridge`** (opt-in, `--automation`) — a scripting API, so an
   agent or console snippet can attach files with no modal, no clicks and no
   screenshots. See [Automation](#3-automation--windowfilebridge).

## Build status — all phases complete

- [x] **Backend** — endpoints + security tests passing.
- [x] **Extension skeleton** — manifest, availability-polling service worker,
      status badge/popup.
- [x] **Interception + injection** — MAIN-world picker patches; the
      `input.files` setter + `change` dispatch (verified in a real engine).
- [x] **Modal UI + path verification** — open shadow root, page-CSS-proof
      styling, built-in token field, `/stat`-driven exists/is-a-file check on the
      typed path, `multiple`, Esc / click-outside cancel.
- [x] **Drag-and-drop** — synthesized `drop` carrying the same `DataTransfer`,
      triggered by a keyboard shortcut for input-less sites.
- [x] **Automation API** (0.2.0) — `window.filebridge`, `/list`, unlock-by-token.

---

## 1. Backend

### Build & run

```bash
cd backend
go build -o filebridge .
./filebridge --root /Users/me
```

- `--root` is the only **required** flag. The port is fixed at **8765**
  (hardcoded on both sides). Set `--root` broad enough to reach the files you'll
  type — e.g. your home directory — since paths are validated to live inside it.
- `--automation` opts into the [`window.filebridge`](#3-automation--windowfilebridge)
  scripting API. **Off by default**, because it is the difference between "this
  extension reads a file when a human types its path" and "page JavaScript can
  read anything under `--root`". With it on, every read is logged to stdout.
- `--token 123456` pins the token (4–12 digits) instead of minting a random one,
  so the extension stays connected across daemon restarts. Convenient for a long
  automation session; weaker than the random default, since anyone who learns
  the value can read `--root` for as long as the daemon runs.
- On start it prints a short, OTP-style **token** like `648-438` (6 random
  digits). Paste it into the picker (see below). You can type it with or without
  the hyphen. A new token is minted every launch; nothing is persisted to disk.

### Lifecycle: single instance + idle shutdown

- **One process, newest wins.** The port is the lock — only one instance can
  hold `127.0.0.1:8765`. On launch, if an **older filebridge** already holds the
  port, it is stopped (SIGTERM, then SIGKILL) and the new one takes over. If the
  port is held by something that isn't filebridge, it refuses to kill it and
  exits with an error instead. (Owner lookup uses `lsof`/`ps`, verified by name
  before any kill.)
- **Auto-shutdown after 10 min idle.** The daemon exits after 10 minutes with no
  **browsing** request (`/stat` or `/file`). Availability probes (`/health`,
  which the extension polls every 30 s) deliberately **don't** count, so idle
  really means "you stopped picking files", not "the tab is closed". Relaunch it
  when you need it again. Override the window for testing with the
  `FILEBRIDGE_IDLE` env var (e.g. `FILEBRIDGE_IDLE=30s`).
- **Stop on demand.** You don't have to wait out the idle timer — click **Stop
  backend** in the extension popup (shown once connected) to shut the daemon
  down immediately. It POSTs the auth-gated `/shutdown` endpoint; relaunch the
  CLI to bring it back.

### Endpoints

All require `Authorization: Bearer <token>`. The `path` may be
**absolute** (`/Users/me/Documents/pic.png`) or relative to `--root`.

| method | path                 | response                                                        |
|--------|----------------------|-----------------------------------------------------------------|
| GET    | `/health`            | `{"ok":true,"root":"/Users/me","version":"0.2.0","automation":false,"idleSeconds":600,"idleRemaining":588,"uptimeSeconds":12}` |
| GET    | `/stat?path=<abs>`   | `{"exists":true,"isDir":false,"name":"pic.png","size":1234}` — or `{"exists":false}` if it doesn't resolve inside root |
| GET    | `/list?path=<dir>&glob=<pat>` | `{"dir":"…","entries":[{"name":"a.png","isDir":false,"size":1234}],"truncated":false}` — immediate children only, never recursive; `path` defaults to the root, `glob` is an optional `filepath.Match` on the name. Used only by the automation API |
| GET    | `/file?path=<abs>`   | raw bytes; `Content-Type` sniffed, `Content-Length` set; `Range` supported |
| POST   | `/shutdown`          | `{"ok":true,"shuttingDown":true}`; stops the daemon gracefully after the response is sent |

### Security model

- **Loopback only** (`127.0.0.1`), **bearer token** on every request
  (constant-time compare).
- **Short (OTP-style) token — why it's safe here.** The token is only 6 digits
  (~1M values), which is fine given the surrounding controls:
  - **Web pages can't use it at all.** With no CORS (below), a page's `fetch`
    carrying an `Authorization` header triggers a preflight that gets `401` and
    no CORS headers, so the browser never sends the real request — regardless of
    token length.
  - **Local same-user processes gain nothing** — they can already read `--root`
    directly.
  - **Brute-force is throttled.** Wrong-token requests are rate-limited to 10
    per minute (a full sweep would take ~70 days); tokenless availability probes
    are never counted, so the extension's polling can't lock you out, and a
    valid token is never refused.
- **No CORS.** The only client is the extension's service worker, whose fetch is
  authorized by the extension's `host_permissions` for `127.0.0.1` and is
  therefore not subject to browser CORS at all. Nothing else should be talking
  to this daemon.
- **Path containment** (the part that matters most). The root is canonicalized
  once with `EvalSymlinks` at startup (macOS `/tmp`→`/private/tmp`). Per request:
  reject NUL bytes → an absolute input is `Clean`'d, a relative one is joined
  onto root → prefix-check against root **before** any FS access (no existence
  oracle) → `EvalSymlinks` → prefix-check again (catches symlink escape). The
  prefix test compares against `root + "/"` so `/root-evil` can't masquerade as
  inside `/root`.
- Outside-root → `403`, missing → `404`, malformed → `400`.

### Verify

```bash
cd backend
go test ./... && go test -race ./...
```

Table-driven tests cover `../` traversal, absolute paths (inside & outside
root), symlink escape, NUL bytes, the sibling-prefix guard, auth (including
hyphen/space token normalization), and brute-force rate limiting. Stdlib only,
no dependencies.

---

## 2. Extension

### Load

1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** →
   select the `extension/` folder. (The ID is not pinned — it doesn't need to
   be, since there's no CORS allowlist to match.)
2. Start the backend (`./filebridge --root /Users/me`). The toolbar badge shows:
   - **`off`** (grey) — daemon not running.
   - **`•`** (amber) — running, but no valid token yet.
   - **`on`** (green) — connected.
3. Trigger the picker (click any file input on a page, or press
   **Ctrl/Cmd+Shift+F**) and **paste the token into the field at the top of the
   modal**. It's saved in the extension's storage (`chrome.storage.local`) and
   reused thereafter.

### Configuration model

- **Port** is fixed at 8765 — nothing to set.
- **Token** is entered in the modal itself — or supplied by
  `window.filebridge.unlock(token)`, which verifies it against the daemon and
  stores it — and kept in `chrome.storage.local`, the extension's own storage,
  **not** the page's `localStorage` (which every website could read). There is no
  separate options page.
- **Backend "state" is just availability** — the service worker treats *any*
  HTTP response from the port (even a `401`) as "reachable". That availability
  is what gates interception; the token only affects whether verifying/fetching
  succeeds, handled inline in the modal. This is why a fresh install with no
  token still opens the modal (so you can paste one) instead of being stuck.

### How it works

- **`content-main.js` (MAIN world, `document_start`)** shares the page's JS
  realm. It patches `HTMLInputElement.prototype.click`/`showPicker` and adds a
  capture-phase click backstop (covers `<label>` activation). It performs the
  actual `input.files` assignment and the synthesized `drop`, because a
  `File`/`DataTransfer` must come from the **page realm** or frameworks like
  React reject it. It cannot use `chrome.*`.
- **`content-isolated.js` (ISOLATED world)** can use `chrome.*` and renders the
  modal in an **open shadow root** (with `id="filebridge-modal"` on the host and
  `data-fb="path|token|attach|…"` on its fields, so it can be driven by a script
  as well as by hand — closed bought no CSS isolation, only opacity to tooling).
  It also answers the `window.filebridge` RPCs. It bridges backend status and file bytes
  between the service worker and the MAIN world.
- **`service-worker.js`** is the only component that touches the network.
- **Injection path:** isolated world asks the SW for bytes (base64 over
  `chrome.runtime`, since that channel is JSON-only) → decodes to an
  `ArrayBuffer` → `postMessage` to MAIN (structured clone preserves binary) →
  MAIN builds a page-realm `File`/`DataTransfer`, sets `input.files`, dispatches
  `input`+`change`.

### Page-CSS isolation (modal)

A shadow root blocks page *selectors* from matching the modal, but inheritable
properties (font, color, line-height, letter-spacing…) still leak in through the
host. The modal defends on both fronts: `:host { all: initial }` cuts
inheritance at the boundary, and the modal's top container re-declares every
inheritable typographic property explicitly (so descendants inherit from the
modal, never the page). All colors come from self-contained CSS variables with a
`prefers-color-scheme` dark set. Verified by rendering under deliberately
hostile page CSS (Comic Sans, magenta `!important`, giant text, lime borders) in
both light and dark — the modal is unaffected.

### Fallback guarantee

If the backend is **not reachable**, every picker patch is a transparent
pass-through to the original — the native OS dialog behaves exactly as if the
extension were absent. MAIN starts with availability `false` and only intercepts
once the isolated world reports the port open.

### Using it

- **File-input sites:** click the page's "choose file" control. The filebridge
  modal opens instead of the OS dialog. Type a **full path** into the (empty)
  field; it is verified against `/stat` as you type (✓ file found / ✗ no such
  file / ✗ that's a directory) and can only be attached once it resolves to an
  existing file. `multiple` lets you add several files (Enter or **Add** to
  basket each, then Attach). Esc or click-outside cancels and leaves the page
  input untouched.
- **Drop-only sites (no visible input):** press **Ctrl/Cmd+Shift+F**. Type the
  file path(s); a `drop` is synthesized onto the element under your cursor.
  (Heuristic target — hover the dropzone before firing the shortcut.)

### Security caveats (honest limits)

- The MAIN↔ISOLATED channel is `window.postMessage`. A per-document random
  `channelId` plus a per-open `nonce` stop a page script from **spoofing** an
  injection, but `postMessage` is observable — a hostile page could **read** the
  bytes in transit. Since those bytes are the file you're deliberately handing to
  that page anyway, this isn't a new exposure, but don't treat the channel as
  confidential.
- The token lives in `chrome.storage.local`, readable by the extension only —
  not by pages. It is transmitted to the loopback backend as a bearer header.
- The drop target is a hover heuristic, not a precise selection.
- Content scripts run in the top frame only (no `all_frames`); file inputs
  inside cross-origin iframes aren't intercepted yet.

### Permissions

`storage` (the token) and `host_permissions: http://127.0.0.1:*/*` (the SW's
backend fetch) — nothing else. The 30 s availability cadence is driven by the
content scripts pinging the SW plus a re-check on tab activation, specifically to
avoid needing the `alarms` permission.

---

## 3. Automation — `window.filebridge`

Driving the picker from a script means screenshotting a modal, clicking
coordinates and synthesizing keystrokes, **once per file** — slow, and it breaks
the moment the window is resized. This API does the same work with no UI.

```bash
filebridge --root ~/projects/my-repo --automation
```

The banner then prints the exact snippet to paste. Once per page:

```js
await window.filebridge.unlock('944-200')   // token from the daemon banner
```

`unlock` verifies against the daemon **and stores the token for the extension**,
so it doubles as first-time setup — a fresh browser profile never has to visit
the modal's token field.

### API

| Call | Does |
|---|---|
| `await filebridge.status()` | `{up, authed, automation, unlocked, root, error}`. Never gated — it is how you discover what you need. |
| `await filebridge.unlock(token)` | Authenticate this document. `{unlocked:true, root}`. |
| `await filebridge.stat(path)` | `{exists, isDir, name, size}` |
| `await filebridge.read(path)` | The file as UTF-8 text — no input element involved. |
| `await filebridge.readJSON(path)` | …parsed. |
| `await filebridge.readBytes(path)` | …as an `ArrayBuffer`. |
| `await filebridge.list(dir?, {glob}?)` | `{dir, entries:[{name,isDir,size?}], truncated}` — sorted by name, not recursive. |
| `await filebridge.attach(target, paths)` | Put file(s) into one `<input type=file>`. |
| `await filebridge.attachMany(pairs)` | Many inputs, **one** round trip. |
| `await filebridge.drop(target, paths)` | Synthesize a drag-and-drop onto any element. |

`target` accepts a **CSS selector**, an **element**, or a **number** — the index
into `document.querySelectorAll('input[type=file]')`, because "the Nth upload
slot" is how a row of identical inputs is actually described. `paths` is a
string or array, absolute or relative to `--root`.

```js
// eight upload slots, eight files, one call
const results = await window.filebridge.attachMany([
  [0, 'shots/en/00-hero.png'],
  [1, 'shots/en/01-analytics.png'],
  // …
])
results.every(r => r.ok)

// discover, then attach
const { entries } = await window.filebridge.list('shots/en', { glob: '*.png' })
await window.filebridge.attachMany(entries.map((e, i) => [i, `shots/en/${e.name}`]))

// a dropzone with no file input
await window.filebridge.drop('#dropzone', 'notes.txt')

// bulk data into a page whose CSP forbids eval() — no <script>, no pasting
const config = await window.filebridge.readJSON('data/20-locales.json')
```

`read`/`readJSON` exist because "attach a .json to a throwaway input, then call
`.text()` on it" is the standard way to get bulk data past a strict CSP, and
making callers fabricate a fake file input for that is silly. Reading 60 KB of
data this way costs nothing, where pasting it into a page costs 60 KB.

Each call resolves after `input.files` is set and `input`/`change` have been
dispatched, so the page's framework has already seen the selection when your
`await` returns. Errors reject with a message that says what to do
(`locked — call await window.filebridge.unlock("<token>") first`).

### What this trades away, precisely

Without `--automation`, a web page **cannot** use filebridge at all: its `fetch`
to the daemon is refused at the CORS preflight, and no page-facing API exists.
That property is the whole security story in §1, and turning automation on
**gives it up** — while the daemon runs, page JavaScript that knows the token
can read any file under `--root`.

Three things keep that bounded, and it is worth being clear that the first is
the only real one:

1. **It is off unless you ask for it**, per daemon launch, by the person who
   chose `--root`. A plain `filebridge --root ~` behaves exactly as before.
2. **Per-document unlock.** The token lives in the extension's storage, which
   pages cannot read, and wrong guesses hit the daemon's 10-per-minute limiter
   — so an unrelated tab cannot unlock itself even while automation is on. The
   unlock is not persisted: every page load must present the token again.
3. **Every read is logged** to the daemon's stdout, so an unattended session
   leaves a trail.

The enforcement lives in the **extension**, not the daemon — the daemon still
serves `/file` to whoever holds the token, because the manual picker needs it.
`--automation` is therefore an *advertisement* that the extension keys off, plus
the switch that turns on read logging. If you do not trust the pages you are
about to open, do not pass the flag.

Scope it the way you would an ssh agent: point `--root` at the one project you
are working on rather than `$HOME`, and stop the daemon when you're done
(popup → **Stop backend**, or wait out the idle timer).

---

## 4. Test harness

`testpage/` is a static page with eight upload slots, a `multiple` input and a
dropzone, plus fixture files under `testpage/fixtures/`. It reports every
`change`/`drop` event it sees, and says on load whether `window.filebridge`
turned up — so "extension not loaded" is visibly different from "API broken".

```bash
python3 -m http.server 8931 --directory testpage
filebridge --root "$PWD" --automation
```

Then open <http://127.0.0.1:8931/>. Serve it over http — content scripts do not
run on `file://` unless you grant the extension file access.

Note that **editing extension code requires a manual reload** (`chrome://extensions`
→ reload on the filebridge card) before a page will pick it up; a stale content
script is the most common reason a change appears to have no effect.
