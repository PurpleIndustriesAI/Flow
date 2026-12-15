/**
 * Flow extension popup controller (LIST-091 refresh).
 *
 * Pairing is AUTOMATIC (LIST-029): when the popup opens without a stored
 * token it immediately kicks off pair.start — no button click needed.
 * Once a token exists the pair UI HIDES: reopening the popup silently
 * reconnects through the stored token (round-2 auth-failure recovery in
 * background.js re-pairs on a genuine rejection and clears the token, which
 * is the only time the pair button reappears besides first run).
 *
 * Settings: every checkbox/text field persists to chrome.storage.local ON
 * CHANGE (previously only the Start click saved them, so toggling a box and
 * closing the popup lost the change — the "settings reset" bug).
 *
 * Recording state: the popup reflects BOTH capture paths — the extension's
 * own capture (service worker `capture.status`, rehydrated across worker
 * restarts) AND a desktop-side recording, read from the bridge's public
 * token-free `GET /status` (LIST-047). It polls while the popup is open and
 * shows the session name + elapsed time.
 */
const $ = (id) => document.getElementById(id);
const fields = ["bridgeUrl", "bridgeToken", "sessionName", "captureRequestBodies", "captureResponseBodies", "captureFieldValues", "captureF12Grade"];

/** Send a message to the service worker and unwrap its {ok,result} envelope. */
async function send(type, extra = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...extra });
  if (!response?.ok) throw new Error(response?.error || "Extension operation failed");
  return response.result;
}

/** Popup-side mirror of background.js's DEFAULT_SETTINGS. Keep the two in sync.
 *
 *  Settings are read STRAIGHT from chrome.storage.local rather than through a
 *  `settings.get` message, because waking a dormant MV3 service worker is the
 *  single biggest cost of a toolbar click, and this is plain storage the popup
 *  can read for itself. The worker remains the authority for everything
 *  stateful (capture, pairing) and for writes; this is only the same storage
 *  read it would otherwise have performed on our behalf. */
const DEFAULT_SETTINGS = {
  bridgeUrl: "ws://127.0.0.1:32146/ws",
  bridgeToken: "",
  captureRequestBodies: false,
  captureResponseBodies: false,
  captureFieldValues: false,
  sessionName: "",
  captureF12Grade: true,
  maxResponseBodyBytes: 1048576,
  ...FlowControlAccess.defaults
};

/** Current settings, read without involving the service worker. */
async function readStoredSettings() {
  return { ...DEFAULT_SETTINGS, ...(await chrome.storage.local.get(DEFAULT_SETTINGS)) };
}

/** Read the settings form fields into a plain settings object. */
function readSettings() {
  return Object.fromEntries(fields.map((id) => {
    const element = $(id);
    return [id, element.type === "checkbox" ? element.checked : element.value.trim()];
  }));
}

/** Reflect pairing state: paired hides the pair UI entirely (LIST-091). */
function renderPairing(settings) {
  const paired = Boolean(settings.bridgeToken);
  $("pair-section").classList.toggle("hidden", paired);
  $("paired-note").classList.toggle("hidden", !paired);
}

/**
 * Run the pairing flow and narrate every state. Used by the automatic
 * on-open attempt and the manual pair button alike.
 */
async function pairNow() {
  $("error").textContent = "";
  $("pair").disabled = true;
  // The desktop user has ~60 s to approve before the request expires.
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

/** Derive the bridge's HTTP origin from the configured WebSocket URL. */
function baseFromBridgeUrl(url) {
  return String(url || "ws://127.0.0.1:32146/ws")
    .replace(/^ws/i, "http")
    .replace(/\/ws\/?$/, "");
}

/** Cached bridge origin. `initialize()` seeds it from the settings it already
 *  fetched, and the bridgeUrl field updates it on change, so neither the first
 *  paint nor the 2 s poll pays for an extra service-worker round trip just to
 *  re-read a URL that almost never changes. */
let bridgeBase = null;

/** Last desktop status seen (undefined = not probed yet, null = unreachable).
 *  Lets a repaint reuse the previous answer instead of blanking the line. */
let lastDesktop;

/** Public desktop recorder status (LIST-047: token-free), null when the
 *  desktop app is not running or unreachable.
 *
 *  The timeout is deliberately short: this is a loopback request, so it either
 *  answers in single-digit milliseconds or the desktop app is not running. A
 *  long timeout would hold the popup's status line hostage on every open. */
async function desktopStatus() {
  try {
    if (bridgeBase === null) bridgeBase = baseFromBridgeUrl((await readStoredSettings()).bridgeUrl);
    const response = await fetch(`${bridgeBase}/status`, { signal: AbortSignal.timeout(600) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/** "1:23" style elapsed from an ISO start time; "" when unknown. */
function elapsedSince(iso) {
  const start = Date.parse(iso || "");
  if (Number.isNaN(start)) return "";
  const total = Math.max(0, Math.floor((Date.now() - start) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** Render state from BOTH recording paths (extension capture + desktop).
 *
 *  LIST-027: a capture that has suffered a debugger detach is NOT reported as
 *  a clean "Recording". The user is told the archive already has a hole in it,
 *  because the alternative is handing them a HAR they believe is complete. */
function render(capture, desktop) {
  const name = desktop?.session_name?.trim();
  if (capture?.recording) {
    const elapsed = elapsedSince(capture.startedAt);
    const base = `Recording browser capture · ${capture.harEntries || 0} HAR entries${elapsed ? ` · ${elapsed}` : ""}`;
    if (capture.attached === false) {
      $("status").textContent = `${base} · CAPTURE PAUSED: the DevTools debugger detached, ` +
        "reconnecting. Requests during the gap are not being recorded (close DevTools on the recorded tab).";
    } else if (capture.captureGaps > 0) {
      $("status").textContent = `${base} · WARNING: ${capture.captureGaps} capture gap(s) so far, ` +
        "the HAR will be marked INCOMPLETE.";
    } else {
      $("status").textContent = base;
    }
  } else if (desktop?.recording) {
    $("status").textContent = `Recording${name ? ` · ${name}` : " (desktop session)"}${elapsedSince(desktop.started_at) ? ` · ${elapsedSince(desktop.started_at)}` : ""}`;
  } else {
    $("status").textContent = desktop === null ? "Not recording (desktop app not detected)" : "Not recording";
  }
  // Start joins whatever is active (or starts fresh); Stop ends THIS
  // extension's capture only — a desktop-only recording is stopped there.
  $("start").disabled = Boolean(capture?.recording);
  $("stop").disabled = !capture?.recording;
}

async function refreshRecentSteps() {
  const list = $("recent-steps");
  const count = $("step-count");
  if (!list || !count) return;
  try {
    const steps = await send("steps.recent");
    count.textContent = String(steps.length);
    list.replaceChildren();
    if (!steps.length) {
      const empty = document.createElement("li");
      empty.className = "empty-step";
      empty.textContent = "No browser actions yet.";
      list.appendChild(empty);
      return;
    }
    for (const step of steps) {
      const item = document.createElement("li");
      const kind = document.createElement("span");
      kind.className = "step-kind";
      kind.textContent = String(step.kind || "browser.action").replace(/^browser\./, "");
      item.append(kind);
      if (step.label) item.append(document.createTextNode(` · ${step.label}`));
      if (step.url) {
        const url = document.createElement("div");
        url.className = "step-url";
        try { url.textContent = new URL(step.url).host || step.url; }
        catch { url.textContent = step.url; }
        item.append(url);
      }
      list.appendChild(item);
    }
  } catch {
    // Service worker may still be waking; the next status tick retries.
  }
}

/** One status refresh cycle.
 *
 *  Paint speed matters here: the popup is opened by a toolbar click and has to
 *  show something true straight away. The extension's own capture state is a
 *  local service-worker call, so it renders the moment it lands; the desktop
 *  probe is a network round trip and only repaints when it resolves. Awaiting
 *  BOTH before the first paint is what made the popup feel slow to open. */
async function refreshStatus() {
  let capture = null;
  try { capture = await send("capture.status"); } catch { /* worker waking up */ }
  render(capture, lastDesktop);
  refreshRecentSteps().catch(() => {});
  // An active extension capture already tells the whole story, so skip the
  // desktop probe entirely and keep the popup on the local fast path.
  if (capture?.recording) return;
  lastDesktop = await desktopStatus();
  render(capture, lastDesktop);
}

async function initialize() {
  const api = globalThis.browser || globalThis.chrome;
  $("extensionVersion").textContent = api.runtime.getManifest().version;
  try {
    const settings = await readStoredSettings();
    for (const id of fields) {
      const element = $(id);
      if (element.type === "checkbox") element.checked = Boolean(settings[id]);
      else element.value = settings[id] || "";
    }
    // Persist ON CHANGE (LIST-091): previously only the Start click saved
    // the form, so closing the popup after toggling a box lost the change.
    for (const id of fields) {
      const element = $(id);
      element.addEventListener("change", async () => {
        const value = element.type === "checkbox" ? element.checked : element.value.trim();
        await send("settings.set", { settings: { [id]: value } }).catch(() => {});
        // Keep the cached origin in step with the field it came from.
        if (id === "bridgeUrl") bridgeBase = baseFromBridgeUrl(value);
        if (id === "bridgeToken") renderPairing(await readStoredSettings());
      });
    }
    renderPairing(settings);
    // Seed the origin from the settings just fetched: the desktop probe then
    // costs one loopback request, not a second worker round trip.
    bridgeBase = baseFromBridgeUrl(settings.bridgeUrl);
    // Deliberately NOT awaited: the status probe must not delay the pairing
    // kick-off below, and its result paints itself as soon as it lands.
    refreshStatus().catch(() => {});
    // Automatic pairing (LIST-029): no stored token -> start pairing right
    // away. Remembered clients resolve this instantly without a prompt.
    if (!settings.bridgeToken) {
      $("pair-status").textContent = "Pairing…";
      await pairNow();
    }
  } catch (error) {
    $("error").textContent = error.message;
  }
}

$("pair").addEventListener("click", pairNow);

$("start").addEventListener("click", async () => {
  $("error").textContent = "";
  try {
    await send("settings.set", { settings: readSettings() });
    // Resolve the target tab HERE, in the popup's own window context
    // (LIST-075): a service-worker-side currentWindow query can pick a
    // different window than the one hosting this popup, which silently
    // attached the debugger to a tab the user was not looking at.
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await send("capture.start", { tabId: tab?.id, sessionName: $("sessionName").value.trim() });
    await refreshStatus();
  } catch (error) {
    $("error").textContent = error.message;
  }
});

$("stop").addEventListener("click", async () => {
  $("error").textContent = "";
  try {
    await send("capture.stop");
    await refreshStatus();
  } catch (error) {
    $("error").textContent = error.message;
  }
});

/* --- Diagnostics (LIST-097) ---------------------------------------------------
   Compact key/value text for bug-report screenshots: the worker's own
   diagnostics object plus the token-free desktop /status line. Refreshes
   when the section opens and on the 2 s poll while it stays open. */

/** Flatten nested objects one level into "a.b = value" lines. */
function diagLines(object, prefix = "") {
  const lines = [];
  for (const [key, value] of Object.entries(object || {})) {
    const label = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object") lines.push(...diagLines(value, label));
    else lines.push(`${label} = ${value === null ? "—" : value}`);
  }
  return lines;
}

async function refreshDiagnostics() {
  const section = $("diagnostics");
  if (!section.open) return;
  try {
    const snapshot = await send("diagnostics.get");
    const desktop = await desktopStatus();
    const lines = diagLines(snapshot);
    lines.push(`desktop.reachable = ${desktop !== null}`);
    if (desktop) lines.push(`desktop.recording = ${desktop.recording}`);
    $("diag-body").textContent = lines.join("\n");
  } catch (error) {
    $("diag-body").textContent = `diagnostics unavailable: ${error.message}`;
  }
}

$("diagnostics").addEventListener("toggle", () => refreshDiagnostics().catch(() => {}));

// Live state while the popup is open (LIST-091): the desktop side can
// start/stop recordings without touching this popup. The collapsed
// Diagnostics section (LIST-097) refreshes on the same tick while open.
setInterval(() => {
  refreshStatus().catch(() => {});
  refreshDiagnostics().catch(() => {});
}, 2000);

initialize();
