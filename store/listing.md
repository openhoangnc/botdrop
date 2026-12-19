# Chrome Web Store listing

Text to paste into the Developer Dashboard. Upload `dist/botdrop-extension-<version>.zip`
from `npm run pack:extension`.

## Store listing

**Name** (from the manifest): botdrop: Upload Large Files for Claude and AI Agents

**Summary** (from the manifest description, 132 characters max):
Lets AI agents and scripts attach local files of any size to web pages, and replaces file dialogs with a path picker.

**Category:** Developer Tools

**Description:**

botdrop puts files from your computer into web pages without the file dialog,
so AI browser agents, test scripts and people can upload files by path.

For AI agents and scripts
• Attach files to any file input, including hidden and multiple-file inputs, with one call: window.botdrop.attach("#upload", "video.mp4")
• Fill many upload slots at once, drop files onto dropzones, or read local JSON into a page
• Works inside iframes, cross-origin ones included: window.botdrop.frame("#widget").attach(0, "cv.pdf")
• No 50 MB cap: files stream in 4 MB chunks, so a large video uploads the same way a small text file does
• Works with Claude in Chrome, Playwright, Puppeteer, or any tool that runs JavaScript in a page

For people
• Click any file input and type a path such as ~/Pictures/cat.png instead of browsing a dialog
• Press Ctrl/Cmd+Shift+F to drop files onto a page that only has a dropzone

How it works
botdrop needs its companion command-line server, which serves one folder on 127.0.0.1:

    npx botdrop --root ~/Pictures

Paste the token it prints into the toolbar popup, and that folder is available to the picker. Start a server with --automation to let page scripts use window.botdrop after they call unlock(token). Each server stops by itself after 10 minutes without use.

Everything stays on your computer. botdrop talks only to servers you start on 127.0.0.1 and sends nothing anywhere else.

botdrop is an independent open-source project, not made by or affiliated with Anthropic.

Source and documentation: https://github.com/openhoangnc/botdrop

## Privacy practices tab

**Single purpose:**
Attach local files, served by the user's own botdrop server on 127.0.0.1, to web pages by typed path or from page scripts.

**Permission justifications:**

- `storage`: keeps the tokens of the user's local botdrop servers (session storage, cleared when Chrome closes) and the on/off setting for the file picker.
- Host permissions `http://127.0.0.1:8765/*` to `http://127.0.0.1:8784/*`: the extension finds the user's botdrop servers on these local ports and reads the files the user asks for. It contacts no other host.
- Content scripts on all sites: the user can attach files on any website, so the picker has to be able to open wherever a page opens a file dialog, including in embedded frames. Apart from noting which element is under the mouse pointer (kept in memory, for the drop shortcut), the scripts act only when a page opens a file dialog after a user click, when the user presses the drop shortcut, or when a page script calls window.botdrop after unlocking with a token.

**Remote code:** No. All code ships in the package.

**Data usage:** Tick these two, with these notes:

- "Website content": the extension passes files the user picks to the page they are on.
- "User activity": it notes the mouse pointer's position on the page, in memory only, to decide where the drop shortcut drops files. Nothing is saved or sent anywhere.

Certify: not sold, not used for unrelated purposes, not used for creditworthiness.

**Privacy policy URL:** https://github.com/openhoangnc/botdrop/blob/main/PRIVACY.md

## Images

`npm run store:assets` drives the real extension on `store/demo.html` and writes
these to `dist/store/`:

- Store icon (128×128): `extension/icons/icon-128.png`
- Screenshots (1280×800): `screenshot-1-picker.png`, `screenshot-2-agent.png`, `screenshot-3-popup.png`
- Small promo tile (440×280): `promo-small-440x280.png`
