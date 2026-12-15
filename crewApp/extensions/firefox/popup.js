/**
 * Flow Firefox extension popup controller.
 *
 * Same UX as Chrome: auto-pairs on open, start/stop recording, advanced
 * settings. Uses `browser.*` APIs (Firefox MV2 Promise-based).
 */
const $ = (id) => document.getElementById(id);
const fields = ["bridgeUrl", "bridgeToken", "captureRequestBodies", "captureResponseBodies", "captureFieldValues"];

async function send(type, extra = {}) {
  const response = await browser.runtime.sendMessage({ type, ...extra });
  if (!response?.ok) throw new Error(response?.error || "Extension operation failed");
  return response.result;
}

function readSettings() {
  return Object.fromEntries(fields.map((id) => {
    const element = $(id);
    return [id, element.type === "checkbox" ? element.checked : element.value.trim()];
  }));
}

function renderPairing(settings) {
  $("pair-status").textContent = settings.bridgeToken
    ? "Paired ✓ with the desktop app."
    : "Not paired yet.";
}

async function pairNow() {
  $("error").textContent = "";
  $("pair").disabled = true;
  $("pair-status").textContent = "Approve in Crew > Flow > Browser extensions within 60 seconds.";
  try {
    const settings = await send("pair.start");
    renderPairing(settings);
  } catch (error) {
    $("pair-status").textContent = "Not paired yet.";
    $("error").textContent = error.message;
  } finally {
    $("pair").disabled = false;
  }
}

function render(status) {
  if (!status.recording) {
    $("status").textContent = "Not recording";
  } else {
    $("status").textContent = `Recording session ${status.sessionId}`;
  }
  $("start").disabled = status.recording;
  $("stop").disabled = !status.recording;
}

async function initialize() {
  const api = globalThis.browser || globalThis.chrome;
  $("extensionVersion").textContent = api.runtime.getManifest().version;
  try {
    const settings = await send("settings.get");
    for (const id of fields) {
      const element = $(id);
      if (element.type === "checkbox") element.checked = Boolean(settings[id]);
      else element.value = settings[id] || "";
    }
    renderPairing(settings);
    // Persist every control on change. The old code wired a nonexistent
    // #save button, throwing during popup setup and losing all settings.
    for (const id of fields) {
      const element = $(id);
      element.addEventListener("change", async () => {
        const value = element.type === "checkbox" ? element.checked : element.value.trim();
        await send("settings.save", { settings: { [id]: value } }).catch(() => {});
        if (id === "bridgeToken") renderPairing(await send("settings.get"));
      });
    }
    render(await send("capture.status"));
    if (!settings.bridgeToken) {
      $("pair-status").textContent = "Pairing…";
      await pairNow();
    }
  } catch (error) {
    $("error").textContent = error.message;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  initialize();
  $("pair").addEventListener("click", pairNow);
  $("start").addEventListener("click", async () => {
    try {
      $("error").textContent = "";
      render(await send("capture.start"));
    } catch (error) {
      $("error").textContent = error.message;
    }
  });
  $("stop").addEventListener("click", async () => {
    try {
      $("error").textContent = "";
      render(await send("capture.stop"));
    } catch (error) {
      $("error").textContent = error.message;
    }
  });
});
