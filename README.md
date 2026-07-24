# filebridge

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
  │  ↑ files setter      │  (patches,      (modal UI,        │  (availability,   │
  │  ↑ synth. drop       │   injection)     chrome.runtime)  │   stat, fetch)    │
  └──────────────────────┘                        │ chrome.runtime │            │
                                                   └────────────────┘  fetch ↓   │
                                                                    127.0.0.1:8765
                                                                     filebridge  │
                                                                     --root DIR  │
```

## Build status — all phases complete

- [x] **Backend** — endpoints + security tests passing.
- [x] **Extension skeleton** — manifest, availability-polling service worker,
      status badge/popup.
- [x] **Interception + injection** — MAIN-world picker patches; the
      `input.files` setter + `change` dispatch (verified in a real engine).
- [x] **Modal UI + path verification** — closed shadow root, page-CSS-proof
      styling, built-in token field, `/stat`-driven exists/is-a-file check on the
      typed path, `multiple`, Esc / click-outside cancel.
- [x] **Drag-and-drop** — synthesized `drop` carrying the same `DataTransfer`,
      triggered by a keyboard shortcut for input-less sites.

---

## 1. Backend

### Build & run

```bash
cd backend
go build -o filebridge .
./filebridge --root /Users/me
```

- The **only** flag is `--root`. The port is fixed at **8765** (hardcoded on
  both sides). Set `--root` broad enough to reach the files you'll type — e.g.
  your home directory — since paths are validated to live inside it.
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
| GET    | `/health`            | `{"ok":true,"root":"/Users/me"}`                                |
| GET    | `/stat?path=<abs>`   | `{"exists":true,"isDir":false,"name":"pic.png","size":1234}` — or `{"exists":false}` if it doesn't resolve inside root |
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
- **Token** is entered in the modal itself and stored in
  `chrome.storage.local` — the extension's own storage, **not** the page's
  `localStorage` (which every website could read). There is no separate options
  page.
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
  modal in a **closed shadow root**. It bridges backend status and file bytes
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
