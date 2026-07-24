// filebridge — toolbar popup: shows live backend status.

function sw(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) resolve({ up: false, error: chrome.runtime.lastError.message });
      else resolve(resp || { up: false });
    });
  });
}

async function render() {
  const s = await sw({ type: "getStatus" });
  const dot = document.getElementById("dot");
  const state = document.getElementById("state");
  const root = document.getElementById("root");
  if (s.up && s.authed) {
    dot.className = "dot up";
    state.textContent = "Connected";
    root.textContent = "root: " + (s.root || "");
  } else if (s.up) {
    dot.className = "dot amber";
    state.textContent = "Running — token needed";
    root.textContent = "Open a file picker (or Ctrl/Cmd+Shift+F) and paste your token.";
  } else {
    dot.className = "dot down";
    state.textContent = "Not running";
    root.textContent = s.error ? s.error : "start the filebridge daemon";
  }
}

render();
