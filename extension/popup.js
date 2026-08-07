// filebridge — toolbar popup: shows live backend status.

function sw(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) resolve({ up: false, error: chrome.runtime.lastError.message });
      else resolve(resp || { up: false });
    });
  });
}

const stopBtn = document.getElementById("stop");
const msgEl = document.getElementById("msg");

function setMsg(text, cls) {
  msgEl.textContent = text || "";
  msgEl.className = "msg" + (cls ? " " + cls : "");
}

async function render() {
  const s = await sw({ type: "getStatus" });
  const dot = document.getElementById("dot");
  const state = document.getElementById("state");
  const root = document.getElementById("root");
  if (s.up && s.authed) {
    dot.className = "dot up";
    // Automation is the looser mode — say so plainly here, because this popup
    // is the only place an operator can notice it is on without reading the
    // daemon's stdout.
    state.textContent = s.automation ? "Connected — automation ON" : "Connected";
    root.textContent =
      "root: " +
      (s.root || "") +
      (s.automation ? "\nPage scripts may attach files after unlocking with the token." : "");
  } else if (s.up) {
    dot.className = "dot amber";
    state.textContent = "Running — token needed";
    root.textContent = "Open a file picker (or Ctrl/Cmd+Shift+F) and paste your token.";
  } else {
    dot.className = "dot down";
    state.textContent = "Not running";
    root.textContent = s.error ? s.error : "start the filebridge daemon";
  }
  // Stopping requires the token, so only offer it once connected.
  stopBtn.hidden = !(s.up && s.authed);
}

// Shut the daemon down on demand. Relaunching the CLI brings it back, so this
// is a low-stakes local action — no extra confirmation step.
stopBtn.addEventListener("click", async () => {
  stopBtn.disabled = true;
  setMsg("stopping…", "");
  const resp = await sw({ type: "shutdown" });
  if (resp && resp.ok) {
    setMsg("Backend stopped. Relaunch the CLI to use it again.", "ok");
    await render(); // reflects the now-unavailable state
  } else {
    setMsg((resp && resp.error) || "could not stop backend", "err");
    stopBtn.disabled = false;
  }
});

render();
