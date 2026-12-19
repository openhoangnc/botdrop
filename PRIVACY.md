# botdrop privacy policy

Last updated: 2026-12-19

botdrop has two parts: a Chrome extension and a command-line server
(`botdrop`) that you run on your own computer.

## What the extension handles

- **Files you choose.** The extension reads files only from botdrop servers
  you started yourself on `127.0.0.1` (your own computer). It reads a file only
  when you, or a script you run, ask it to, and gives it to the page you asked for.
- **Server tokens.** The tokens you paste into the popup are kept in Chrome's
  session storage on your computer and are deleted when Chrome closes.
- **One setting.** Whether file dialogs open the botdrop picker is stored in
  Chrome's local storage on your computer.
- **Pointer position.** For the drop shortcut (Ctrl/Cmd+Shift+F), the
  extension notes which element is under the mouse pointer, and in embedded
  frames when the pointer last moved there. This stays in memory on your
  computer, is used only to decide where the shortcut drops files, and is
  never saved or sent anywhere.

## What botdrop does not do

- It sends nothing to the botdrop authors or to any third party. There are no
  analytics, ads, tracking or remote code.
- It connects only to `127.0.0.1` ports 8765–8784, where botdrop servers run.
- It does not read page content, browsing history, form data, or anything
  other than the file inputs and drop targets you send files to and the
  pointer position described above.
- It does not sell or transfer data, or use it for any purpose other than
  attaching the files you ask for.

A web page you attach a file to receives that file, as it would through
Chrome's own file dialog. What that site does with it is covered by that
site's own policy.

## Contact

Open an issue at https://github.com/openhoangnc/botdrop/issues.
