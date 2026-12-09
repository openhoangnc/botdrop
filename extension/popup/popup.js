// filebridge toolbar popup: the served folders, token entry, Stop buttons and
// the interception switch. Tokens are typed here, in the extension's own page,
// because anything typed into a web page can be read by that page.

"use strict";

const $ = (id) => document.getElementById(id);
const isMac = navigator.platform.startsWith("Mac");

$("version").textContent = chrome.runtime.getManifest().version;
$("shortcut").textContent = isMac ? "⌘⇧F" : "Ctrl+Shift+F";

async function sw(msg) {
  const res = await chrome.runtime.sendMessage(msg);
  if (!res?.ok) throw new Error(res?.error ?? "no answer from the extension");
  return res;
}

function minutes(seconds) {
  if (seconds < 60) return "less than a minute";
  const m = Math.round(seconds / 60);
  return `${m} minute${m === 1 ? "" : "s"}`;
}

function serverRow(s) {
  const li = document.createElement("li");
  li.className = `server ${s.unlocked ? "open" : "locked"}`;

  const name = document.createElement("div");
  name.className = "name";
  const folder = document.createElement("span");
  folder.className = "folder";
  folder.textContent = s.root.split("/").filter(Boolean).pop() ?? "/";
  const port = document.createElement("span");
  port.className = "port";
  port.textContent = `:${s.port}`;
  name.append(folder, port);

  const root = document.createElement("div");
  root.className = "root";
  root.textContent = s.root;

  const state = document.createElement("div");
  state.className = "state";
  if (!s.unlocked) state.textContent = "Locked. Paste its token below.";
  else {
    const who = s.automation ? "Picker and page scripts" : "Picker only";
    state.textContent = `${who}. Stops after ${minutes(s.idleRemaining)} unused.`;
  }

  const actions = document.createElement("div");
  actions.className = "actions";
  if (s.unlocked) {
    const stop = document.createElement("button");
    stop.type = "button";
    stop.textContent = "Stop";
    stop.title = `Stop the server for ${s.root}`;
    stop.addEventListener("click", async () => {
      stop.disabled = true;
      try {
        await sw({ type: "stop", id: s.id });
        await render(true);
      } catch (err) {
        say(err.message, "bad");
        stop.disabled = false;
      }
    });
    actions.append(stop);
  }

  li.append(name, actions, root, state);
  return li;
}

let lastKey = "";

async function render(fresh = false) {
  let state;
  try {
    state = await sw({ type: "state", fresh });
  } catch (err) {
    say(err.message, "bad");
    return;
  }
  const { servers, intercept } = state;
  $("intercept").checked = intercept;

  // Rebuild only when something visible changed, so focus and clicks survive polling.
  const key = JSON.stringify(servers.map((s) => [s.id, s.unlocked, Math.round(s.idleRemaining / 60)]));
  if (key === lastKey) return;
  lastKey = key;

  $("servers").replaceChildren(...servers.map(serverRow));
  $("empty").hidden = servers.length > 0;
  const locked = servers.some((s) => !s.unlocked);
  $("unlock").hidden = !locked;
  if (locked && document.activeElement === document.body) $("token").focus();
}

function say(text, kind = "") {
  const el = $("message");
  el.textContent = text;
  el.className = `message ${kind}`;
  if (text && $("unlock").hidden) {
    // Errors from Stop show even when nothing is locked.
    $("unlock").hidden = false;
  }
}

$("unlock").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("token");
  if (!input.value.trim()) return;
  say("Checking…");
  try {
    const { server } = await sw({ type: "unlock", token: input.value });
    input.value = "";
    say(`Unlocked ${server.root}`, "ok");
    await render(true);
  } catch (err) {
    say(err.message, "bad");
    input.select();
  }
});

$("intercept").addEventListener("change", (e) => chrome.storage.local.set({ intercept: e.target.checked }));

$("copy").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("command").textContent);
  $("copy").textContent = "Copied";
  setTimeout(() => ($("copy").textContent = "Copy"), 1500);
});

render(true);
setInterval(() => render(true), 2000);
