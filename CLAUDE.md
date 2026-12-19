# botdrop

A Node server serves one folder on 127.0.0.1. A Chrome MV3 extension replaces
file dialogs with a path picker and exposes `window.botdrop` to pages. It
exists because Claude in Chrome's `file_upload` caps one call at about 10 MB,
all files in the call counted together; large files are a first-class case here.

## Layout

- `backend/`: Node ESM, stdlib only, no build step.
  - `cli.js`: entry point (`serve`, `list`, `stop`, `version`, `help`)
  - `server.js`: `Daemon`, routes, auth, idle tracking
  - `ports.js`: port range, discovery, `stopDaemon`
  - `paths.js`: root containment
  - `lifecycle.js`: exit on idle, parent death and signals
  - `tokens.js`, `format.js`, `mime.js`
  - `test/`: tests
- `extension/`: plain JS, no bundler.
  - `background.js`: discovery, keyring, file streaming over the runtime Port "read"
  - `content/page.js`: MAIN world, document_start; interception and `window.botdrop`
  - `content/bridge.js`: ISOLATED world; talks to the service worker
  - `content/picker.js`: the picker UI, a `<dialog>` in a closed shadow root
  - `popup/`: the toolbar popup
- `scripts/`: `e2e.mjs` (headless Chrome over CDP), `icons.mjs`, `lib/chrome.mjs`.
- `testpage/`: manual and e2e harness page with fixtures.
- `skills/botdrop/SKILL.md`: usage guide for agents. Update it when the CLI flags,
  the `window.botdrop` API or its error messages change.

## Commands

```bash
npm test          # backend unit tests, includes sync.test.js
npm run e2e       # real Chrome + extension + 3 servers; `-- --headed`, `-- --out DIR`
npm run icons     # rebuild extension/icons/*.png from icon.svg
npm run pack:extension   # dist/botdrop-extension-<version>.zip for the Web Store
```

Run both `npm test` and `npm run e2e` after any change to the backend or extension.
The e2e saves picker and popup screenshots (light and dark); look at them after UI changes.

## Invariants

- No npm dependencies, backend or extension.
- The port range (8765, 20 ports) is defined in both `backend/ports.js` and
  `extension/background.js`. `sync.test.js` checks they match.
- A version bump touches 4 places: `package.json`, `backend/server.js` VERSION,
  `extension/manifest.json`, `extension/content/page.js` VERSION. `sync.test.js` checks them.
- Every server must end itself: idle timeout (default 10m), Stop from the popup,
  `botdrop stop`, signals, optional `--exit-with-parent`. A new server never
  kills another one.
- `/hello` and `/auth` do not count as activity; an in-flight download blocks idle.
- File bytes travel as a stream: HTTP stream to the service worker, then 4 MB
  base64 chunks with acks to the page. Never buffer a whole file in one message.

## Releasing

Published as `botdrop` on npm (`npx botdrop`, `npm i -g botdrop`) and on the
Chrome Web Store. The npm package ships only `backend/*.js` and `skills/`
(see `files` in package.json; check with `npm pack --dry-run`).

1. Bump the version in all 4 places, then run `npm test` and `npm run e2e`.
2. `npm publish`.
3. `npm run pack:extension`, then upload the zip in the Web Store dashboard.
   Listing text and permission justifications are in `store/listing.md`.
4. When permissions or data handling change, update `PRIVACY.md` and
   `store/listing.md` first: the store review checks them against the manifest.

## Security rules

- Bind 127.0.0.1 only. Keep the Host check (DNS rebinding) and the
  chrome-extension-only Origin check.
- Path containment is lexical first, then realpath. An outside path must get
  the same error whether or not it exists.
- Tokens are typed only in the popup, never in page DOM. Store them in
  `chrome.storage.session`.
- A page may unlock only an `--automation` server; refuse before storing the token.
- Popup-only service worker handlers check the sender URL (`fromPopup`), not
  `sender.tab`. Tab handlers must reject the popup.
- `page.js` captures native functions at document_start and talks to `bridge.js`
  over a private MessageChannel. Don't route anything through `window.postMessage`.
- Interception only happens with user activation, and never on disabled or
  `webkitdirectory` inputs.

## Working on the extension

After editing extension files, reload the extension at `chrome://extensions`
and reload the page; a stale content script is the usual cause of a change
that seems to do nothing. Branded Chrome ignores `--load-extension`, so the e2e
loads the extension through CDP `Extensions.loadUnpacked`.

## UI

Ink `#1f2833` and signage yellow `#f5c400` / `#ffe27a`. Avoid orange, which
would be confused with Claude's extension. Display text uses DIN Alternate,
body text uses system-ui, and only paths use monospace. Every view has a dark mode.
