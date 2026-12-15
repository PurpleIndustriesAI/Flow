/**
 * Flow extension service worker (MV3 background).
 *
 * Orchestrates a browser recording: attaches the Chrome DevTools Protocol
 * debugger to the active tab (Network + Page domains), converts traffic into
 * redacted HAR entries via HarBuilder, receives DOM events from content.js,
 * and streams everything to the desktop bridge through LocalBridge.
 *
 * Security: the bridge token comes either from the GUI pairing flow
 * (pair.start — triggered automatically on popup open / once at browser
 * startup when unpaired, LIST-029, or manually) or the manual "Advanced"
 * token field; request/response bodies stay off unless explicitly enabled;
 * debugger capture is limited to the tab that started the recording.
 *
 * Capture-gap integrity (LIST-027): the CDP debugger can be detached out from
 * under us mid-session — most commonly by the user opening DevTools on the
 * recorded tab, which Chrome reports as `replaced_with_devtools`. Previously
 * that silently ended HAR capture: the recording was dropped, no
 * `har.complete` was sent, and the desktop wrote a `network.har` that LOOKED
 * complete while missing every request after the detach. That is a
 * correctness problem, not an annoyance, because a HAR is evidence. Now every
 * detach is flushed, recorded as a gap, retried with bounded backoff, and — if
 * recovery fails — the archive is finalized with an explicit
 * INCOMPLETE CAPTURE marker in its `log.creator.comment`. A HAR with a gap
 * never presents itself as whole.
 * MV3 resilience (LIST-075): capture state used to live ONLY in this
 * module's memory. Chromium kills idle service workers; on restart
 * `recording` was null, so debugger + DOM events were silently dropped,
 * capture.status lied, and stopCapture no-opped — har.complete never reached
 * the desktop and network.har stayed empty. Capture state is now persisted
 * in chrome.storage.session and rehydrated on worker start (debugger
 * re-attached when it died with the worker), so a restart costs at most the
 * in-flight requests, never the whole HAR.
 */
import "./agent-core.js";
import "./controlAccess.js";
import { LocalBridge, requestPairing } from "./bridge.js";
import { HarBuilder } from "./har.js";

const DEFAULT_SETTINGS = {
  bridgeUrl: "ws://127.0.0.1:32146/ws",
  bridgeToken: "",
  captureRequestBodies: false,
  captureResponseBodies: false,
  captureFieldValues: false,
  sessionName: "",
  // LIST-079 F12-grade: attach REDACTED response bodies + initiator metadata
  // to every HAR entry. Safe-mode default ON; the unsafe full-capture toggle
  // supersedes it (raw bodies, no redaction).
  captureF12Grade: true,
  maxResponseBodyBytes: 1048576,
  // Owner consent for Crew to drive this browser. Off until set in Settings.
  ...FlowControlAccess.defaults
};

/** HarBuilder options from the current settings (LIST-079 F12-grade). */
function builderOptions(settings) {
  return {
    captureRequestBodies: settings.captureRequestBodies || settings.captureResponseBodies,
    captureResponseBodiesRedacted: settings.captureF12Grade && !settings.captureResponseBodies,
    maxResponseBodyBytes: settings.maxResponseBodyBytes,
    unsafe: settings.captureResponseBodies
  };
}

let recording = null;

/* --- Toolbar badge + Sidekick recent steps (LIST-173) -----------------------
   Permission-neutral: chrome.action and storage.session are already available.
   The badge keeps capture/degradation visible with the popup closed; the last
   15 concise browser actions give the popup a live Sidekick preview without
   storing screenshots or new sensitive fields. */
const RECENT_STEPS_KEY = "recentBrowserSteps";
let recentSteps = [];
const recentStepsReady = chrome.storage.session.get(RECENT_STEPS_KEY)
  .then((stored) => { recentSteps = Array.isArray(stored[RECENT_STEPS_KEY]) ? stored[RECENT_STEPS_KEY] : []; })
  .catch(() => {});

function updateActionBadge() {
  if (!recording) {
    chrome.action.setBadgeText({ text: "" }).catch(() => {});
    chrome.action.setTitle({ title: "Flow: not recording" }).catch(() => {});
    return;
  }
  const degraded = recording.attached === false || (recording.gaps?.length || 0) > 0;
  chrome.action.setBadgeText({ text: degraded ? "!" : "REC" }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: degraded ? "#d97706" : "#dc2626" }).catch(() => {});
  chrome.action.setTitle({ title: degraded ? "Flow: capture degraded" : "Flow: recording" }).catch(() => {});
}

async function rememberRecentStep(payload, occurredAt) {
  await recentStepsReady;
  const label = payload?.label || payload?.description || payload?.target?.label || payload?.selector || "";
  recentSteps.push({
    occurred_at: occurredAt || new Date().toISOString(),
    kind: payload?.kind || "browser.action",
    label: String(label).slice(0, 100),
    url: String(payload?.url || "").slice(0, 240)
  });
  if (recentSteps.length > 15) recentSteps.splice(0, recentSteps.length - 15);
  await chrome.storage.session.set({ [RECENT_STEPS_KEY]: recentSteps }).catch(() => {});
}

async function clearRecentSteps() {
  await recentStepsReady;
  recentSteps = [];
  await chrome.storage.session.set({ [RECENT_STEPS_KEY]: [] }).catch(() => {});
}

async function openSidecar() {
  const url = chrome.runtime.getURL("sidecar.html");
  const windows = await chrome.windows.getAll({ populate: true });
  const existing = windows.find((window) => window.tabs?.some((tab) => tab.url === url));
  if (existing?.id != null) {
    await chrome.windows.update(existing.id, { focused: true });
    return { windowId: existing.id, reused: true };
  }
  const created = await chrome.windows.create({
    url,
    type: "popup",
    width: 460,
    height: 760,
    focused: true
  });
  return { windowId: created.id, reused: false };
}

updateActionBadge();

/* --- Diagnostics (LIST-097) --------------------------------------------------
   The extension maintains its own diagnostics object and pushes it to the
   desktop as `client.diagnostics` over the authenticated socket — on control
   connect, capture start/stop, and on a `diagnostics.query` broadcast. The
   desktop stores the latest report per client and returns it in the
   `extension` section of GET /api/diagnostics. Counters that should survive
   service-worker restarts live in chrome.storage.session (same lifetime
   argument as the capture state above). */

const DIAG_COUNTERS_KEY = "diagCounters";

const diag = {
  paired: false,
  last_pair_at: null,
  auth_failures: 0,
  last_auth_failure_at: null,
  reconnect_attempts: 0,
  capture: {
    active: false,
    tab_id: null,
    debugger_attached: false,
    session_id: null,
    started_at: null,
    har_entries_built: 0,
    har_entries_sent: 0,
    har_entries_dropped: 0,
    browser_events_sent: 0,
    last_error: null
  },
  sw_restarts: 0,
  rehydrate_events: 0,
  last_rehydrate_result: null,
  f12_grade: true
};

/** Restore persisted counters and count THIS worker lifetime (sw_restarts
 *  increments once per module load — that IS the restart signal). */
async function initDiagnostics() {
  const stored = await chrome.storage.session.get(DIAG_COUNTERS_KEY).catch(() => ({}));
  const persisted = stored[DIAG_COUNTERS_KEY] || {};
  diag.sw_restarts = (persisted.sw_restarts || 0) + 1;
  diag.auth_failures = persisted.auth_failures || 0;
  diag.last_auth_failure_at = persisted.last_auth_failure_at || null;
  diag.reconnect_attempts = persisted.reconnect_attempts || 0;
  diag.rehydrate_events = persisted.rehydrate_events || 0;
  diag.last_rehydrate_result = persisted.last_rehydrate_result || null;
  await persistDiagCounters();
}

/** Persist the restart-surviving counters (fire-and-forget safe). */
async function persistDiagCounters() {
  await chrome.storage.session.set({
    [DIAG_COUNTERS_KEY]: {
      sw_restarts: diag.sw_restarts,
      auth_failures: diag.auth_failures,
      last_auth_failure_at: diag.last_auth_failure_at,
      reconnect_attempts: diag.reconnect_attempts,
      rehydrate_events: diag.rehydrate_events,
      last_rehydrate_result: diag.last_rehydrate_result
    }
  }).catch(() => {});
}

/** Plain-JSON snapshot for the desktop (`client.diagnostics`) and the popup
 *  (`diagnostics.get`). Refreshes the volatile paired/f12 fields first. */
async function diagSnapshot() {
  const settings = await getSettings();
  diag.paired = Boolean(settings.bridgeToken);
  diag.f12_grade = Boolean(settings.captureF12Grade);
  diag.extension_version = chrome.runtime.getManifest().version;
  return JSON.parse(JSON.stringify(diag));
}

/** Push the snapshot to the desktop over an authenticated socket. No-op when
 *  the socket is not OPEN (a queued report would be stale on arrival). */
async function reportDiagnostics(bridge) {
  if (!bridge || bridge.socket?.readyState !== WebSocket.OPEN) return;
  bridge.send({ type: "client.diagnostics", payload: await diagSnapshot() });
}

/** Count every scheduled reconnect attempt (LIST-097). */
function noteReconnectAttempt() {
  diag.reconnect_attempts += 1;
  persistDiagCounters();
}

initDiagnostics().catch(() => {});

async function getSettings() {
  return { ...DEFAULT_SETTINGS, ...(await chrome.storage.local.get(DEFAULT_SETTINGS)) };
}

/**
 * The extension's stable client id, generated once and persisted forever.
 * Sent with every pair.request so the desktop's "Remember this client"
 * approval can auto-approve this browser profile in the future (LIST-018).
 */
async function getClientId() {
  const { clientId } = await chrome.storage.local.get("clientId");
  if (clientId) return clientId;
  const generated = crypto.randomUUID();
  await chrome.storage.local.set({ clientId: generated });
  return generated;
}

/**
 * Run the GUI pairing flow (LIST-007): ask the desktop for a token, then
 * persist it so capture.start can authenticate immediately after.
 */
let pairingInFlight = null;
async function pairWithDesktop() {
  if (pairingInFlight) return pairingInFlight;
  pairingInFlight = (async () => {
    const settings = await getSettings();
    const token = await requestPairing(settings.bridgeUrl, { clientId: await getClientId() });
    if ((await getSettings()).bridgeUrl !== settings.bridgeUrl) throw new Error("Pairing address changed. Request pairing again for the current address.");
    await chrome.storage.local.set({ bridgeToken: token });
    diag.paired = true;
    diag.last_pair_at = new Date().toISOString();
    ensureControl().catch(() => {});
    return getSettings();
  })();
  try { return await pairingInFlight; }
  finally { pairingInFlight = null; }
}

/**
 * Automated pairing (LIST-029): when the browser starts with no stored
 * token, try pairing ONCE — no click needed. Bounded by design: this runs
 * at most once per service-worker lifetime (browser startup) and once per
 * popup open (popup.js calls pair.start itself), never in a loop. Remembered
 * clients are auto-approved by the desktop, so this usually completes
 * silently; unknown clients simply surface the Approve/Deny prompt.
 */
let autoPairAttempted = false;
async function maybeAutoPair(reason) {
  if (autoPairAttempted) return;
  autoPairAttempted = true;
  const settings = await getSettings();
  if (settings.bridgeToken) return; // already paired
  try {
    await pairWithDesktop();
    console.info(`Flow: automatic pairing succeeded (${reason})`);
  } catch (error) {
    // Denial, timeout, or desktop not running — all fine; the user can
    // still pair manually from the popup.
    console.info(`Flow: automatic pairing did not complete (${reason}):`, String(error.message || error));
  }
}
// One bounded attempt per browser startup (both events fire the same guard).
chrome.runtime.onStartup.addListener(() => maybeAutoPair("browser startup"));
maybeAutoPair("service worker start");

function debuggerCommand(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

function assertRecordableUrl(url = "") {
  if (/^(chrome|edge|brave|about|devtools):/i.test(url)) {
    throw new Error("Chrome internal pages cannot be recorded");
  }
}

/* --- Capture-state persistence + rehydration (LIST-075) ------------------------
   See the file header for the root cause. The persisted record is the
   minimum needed to resume: tab, session, ownership, start time. */

const CAPTURE_STATE_KEY = "captureState";
let captureStatePersistTimer = null;

/** Coalesce high-frequency entry-count persistence into one write per 250 ms. */
function scheduleCaptureStatePersist() {
  if (captureStatePersistTimer) return;
  captureStatePersistTimer = setTimeout(() => {
    captureStatePersistTimer = null;
    persistCaptureState().catch(() => {});
  }, 250);
}

/** Mirror the in-memory capture state into chrome.storage.session (clears
 *  it when idle). chrome.storage.session survives service-worker restarts
 *  but not a browser restart, which is exactly the lifetime we need. */
async function persistCaptureState() {
  if (recording) {
    await chrome.storage.session.set({
      [CAPTURE_STATE_KEY]: {
        tabId: recording.tabId,
        sessionId: recording.sessionId,
        ownsSession: recording.ownsSession,
        captureHar: recording.captureHar,
        captureSteps: recording.captureSteps,
        startedAt: recording.startedAt,
        // LIST-172: these fields are dereferenced by status()/detach recovery
        // after a service-worker restart. Omitting them made an otherwise
        // successful rehydrate throw on `gaps.length` and wedge capture.
        attached: recording.attached,
        gaps: Array.isArray(recording.gaps) ? recording.gaps : [],
        entriesSent: Number(recording.entriesSent || 0)
      }
    });
  } else {
    await chrome.storage.session.remove(CAPTURE_STATE_KEY);
  }
}

/** Attach the debugger with one recovery retry (LIST-075): a stale session
 *  left behind by a killed service worker answers "Another debugger is
 *  already attached" — detach the zombie and attach cleanly. */
async function attachDebugger(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (error) {
    if (!/another debugger|already attached/i.test(String(error?.message || error))) throw error;
    console.info("Flow: detaching stale debugger session before re-attach");
    await chrome.debugger.detach({ tabId }).catch(() => {});
    await chrome.debugger.attach({ tabId }, "1.3");
  }
}

/** Rebuild `recording` after a service-worker restart. The HarBuilder
 *  cannot be restored (its in-flight request records died with the worker),
 *  but all FUTURE network events flow again; the builder finalizes whatever
 *  it has on stop, and the desktop accepts late HAR messages (LIST-075).
 *  Resuming is abandoned (state cleared) when the desktop session this
 *  capture belonged to is over, or the tab/debugger is unrecoverable. */
async function rehydrateCapture() {
  if (recording) return;
  const stored = await chrome.storage.session.get(CAPTURE_STATE_KEY);
  const state = stored[CAPTURE_STATE_KEY];
  if (!state?.tabId || !state?.sessionId) return;
  // LIST-097: a real rehydrate attempt (persisted capture state existed).
  diag.rehydrate_events += 1;
  diag.last_rehydrate_result = "attempted";
  persistDiagCounters();
  const settings = await getSettings();
  if (!settings.bridgeToken) return; // unpaired: keep state for a later retry

  const bridge = new LocalBridge(settings.bridgeUrl, settings.bridgeToken, {
    clientId: await getClientId(),
    runtimeId: chrome.runtime.id,
    browser: CHROMIUM_BROWSER,
  });
  bridge.onAuthFailure = () => handleAuthFailure();
  bridge.onReconnectAttempt = noteReconnectAttempt;
  try {
    const readyPromise = bridge.waitForReady();
    await bridge.connect();
    const ready = await readyPromise;
    if ((ready.session_id || null) !== state.sessionId) {
      // The desktop session this capture belonged to ended (or another one
      // is running): nothing meaningful to resume.
      bridge.close();
      await chrome.storage.session.remove(CAPTURE_STATE_KEY);
      await chrome.storage.session.remove("recordingStatus");
      diag.last_rehydrate_result = "abandoned-session-ended";
      persistDiagCounters();
      return;
    }

    // Probe whether the debugger session survived the worker restart;
    // re-attach (and re-enable the domains) when it did not. Skipped when
    // this capture never attached (HAR toggled off for the session).
    if (state.captureHar !== false) {
      try {
        await debuggerCommand(state.tabId, "Runtime.evaluate", { expression: "1" });
      } catch {
        await attachDebugger(state.tabId);
        await debuggerCommand(state.tabId, "Network.enable", {
          maxTotalBufferSize: 100000000,
          maxResourceBufferSize: 10000000,
          maxPostDataSize: settings.captureRequestBodies ? 65536 : 0
        });
        await debuggerCommand(state.tabId, "Page.enable");
        console.info("Flow: debugger re-attached after service-worker restart");
      }
    }

    recording = {
      tabId: state.tabId,
      sessionId: state.sessionId,
      ownsSession: state.ownsSession,
      captureHar: state.captureHar !== false,
      captureSteps: state.captureSteps !== false,
      bridge,
      builder: new HarBuilder(builderOptions(settings)),
      settings,
      startedAt: state.startedAt,
      attached: state.captureHar === false ? true : state.attached !== false,
      gaps: Array.isArray(state.gaps) ? state.gaps : [],
      entriesSent: Number(state.entriesSent || 0)
    };
    await chrome.storage.session.set({ recordingStatus: status() });
    updateActionBadge();
    diag.last_rehydrate_result = "resumed";
    diag.capture = {
      ...diag.capture,
      active: true,
      tab_id: state.tabId,
      debugger_attached: state.captureHar !== false,
      session_id: state.sessionId,
      started_at: state.startedAt
    };
    persistDiagCounters();
    console.info(`Flow: browser capture resumed after service-worker restart (session ${state.sessionId})`);
  } catch (error) {
    bridge.close();
    diag.last_rehydrate_result = "failed";
    persistDiagCounters();
    console.warn("Flow: could not resume browser capture:", String(error?.message || error));
  }
}
// The worker may have been restarted mid-capture (see header): try to resume
// before any message arrives. Fire-and-forget; failures only log.
rehydrateCapture().catch(() => {});

async function startCapture(requestedTabId, { captureHar = true, captureSteps = true, sessionName = "" } = {}) {
  if (recording) return status();
  if (!captureHar && !captureSteps) return status(); // nothing left to capture
  const settings = await getSettings();
  if (!settings.bridgeToken) throw new Error("Enter the pairing token from the desktop app");

  // Target tab (LIST-075): prefer the id the POPUP resolved in its own
  // window context. A service-worker-side `currentWindow` query can resolve
  // to a DIFFERENT window than the one hosting the popup, which silently
  // attached the debugger to a tab the user was not looking at.
  let tab = requestedTabId != null
    ? await chrome.tabs.get(requestedTabId).catch(() => null)
    : null;
  if (!tab?.id) {
    // Sidecar windows are type "popup". Resolve the active tab from the last
    // focused NORMAL browser window so Start never targets sidecar.html.
    const normalWindow = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    if (normalWindow?.id != null) {
      [tab] = await chrome.tabs.query({ active: true, windowId: normalWindow.id });
    }
  }
  if (!tab?.id) {
    const candidates = await chrome.tabs.query({ active: true });
    tab = candidates.find((candidate) => !/^(chrome|edge|brave|about|devtools|chrome-extension):/i.test(candidate.url || ""));
  }
  if (!tab?.id) throw new Error("No active browser tab");
  assertRecordableUrl(tab.url);

  const bridge = new LocalBridge(settings.bridgeUrl, settings.bridgeToken);
  bridge.onAuthFailure = () => handleAuthFailure();
  bridge.onReconnectAttempt = noteReconnectAttempt;
  const readyPromise = bridge.waitForReady();
  await bridge.connect();
  const ready = await readyPromise;

  const sessionId = ready.session_id || crypto.randomUUID();
  const ownsSession = !ready.session_id;
  // Unsafe full-capture mode (explicit user choice): response bodies AND
  // request bodies are recorded, and ALL HAR redaction is skipped for this
  // session. See docs/SECURITY.md for the safe/unsafe behavior matrix.
  const builder = new HarBuilder(builderOptions(settings));

  // LIST-089: the HAR toggle gates the whole debugger attach (no attach, no
  // "Flow is debugging this browser" banner, zero network overhead).
  if (captureHar) {
    await attachDebugger(tab.id);
    await debuggerCommand(tab.id, "Network.enable", {
      maxTotalBufferSize: 100000000,
      maxResourceBufferSize: 10000000,
      maxPostDataSize: settings.captureRequestBodies ? 65536 : 0
    });
    await debuggerCommand(tab.id, "Page.enable");
  }

  recording = {
    tabId: tab.id,
    sessionId,
    ownsSession,
    captureHar,
    captureSteps,
    bridge,
    builder,
    settings,
    startedAt: new Date().toISOString(),
    // LIST-027 capture-gap bookkeeping.
    // attached: is the CDP debugger currently live? False during a detach
    //   recovery window, when Network.* events are being lost.
    // gaps: one record per detach, kept for the HAR truncation marker and
    //   the desktop timeline. A non-empty list means the HAR is INCOMPLETE.
    attached: true,
    gaps: [],
    // LIST-075: entries actually streamed, shown live in the popup.
    entriesSent: 0
  };
  await clearRecentSteps();
  updateActionBadge();
  await persistCaptureState();

  // LIST-097: fresh per-capture diagnostics counters.
  diag.capture = {
    active: true,
    tab_id: tab.id,
    debugger_attached: captureHar,
    session_id: sessionId,
    started_at: recording.startedAt,
    har_entries_built: 0,
    har_entries_sent: 0,
    har_entries_dropped: 0,
    browser_events_sent: 0,
    last_error: null
  };

  if (ownsSession) {
    bridge.send({
      type: "session.start",
      session_id: sessionId,
      payload: {
        // LIST-069: an empty name means "auto" — the desktop derives the
        // intelligent title (dominant site/app) at stop. A decorative
        // "Browser recording <date>" name would now WIN over that title.
        name: String(sessionName || "").trim().slice(0, 120),
        initiated_by: "chrome-extension"
      }
    });
  }

  bridge.send({
    type: "browser.capture.start",
    session_id: sessionId,
    payload: {
      tab_id: tab.id,
      title: tab.title || "",
      url: tab.url || "",
      capture_request_bodies: settings.captureRequestBodies,
      capture_response_bodies: settings.captureResponseBodies
    }
  });

  // LIST-089: the browser-steps toggle gates the content-script DOM
  // recorder; HAR-only sessions skip the injection entirely.
  if (captureSteps) {
    const startMessage = {
      type: "recorder.start",
      settings: { captureFieldValues: settings.captureFieldValues }
    };
    try {
      await chrome.tabs.sendMessage(tab.id, startMessage);
    } catch {
      // Content script not loaded yet (e.g. tab predates the extension):
      // inject labels.js first (LIST-040 label builder) then content.js,
      // mirroring the manifest content_scripts ordering.
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["labels.js", "content.js"] });
      await chrome.tabs.sendMessage(tab.id, startMessage);
    }
  }

  await chrome.storage.session.set({ recordingStatus: status() });
  // LIST-097: report the fresh capture state to the desktop.
  reportDiagnostics(bridge).catch(() => {});
  console.info(`Flow: browser capture started on tab ${tab.id} (session ${sessionId}, ${ownsSession ? "extension-owned" : "joined desktop session"}, har=${captureHar}, steps=${captureSteps})`);
  return status();
}

async function getResponseBody(tabId, requestId, limit) {
  try {
    const body = await debuggerCommand(tabId, "Network.getResponseBody", { requestId });
    const estimatedBytes = body.base64Encoded
      ? Math.floor((body.body.length * 3) / 4)
      : new TextEncoder().encode(body.body).length;
    if (estimatedBytes > limit) {
      return { body: `[RESPONSE BODY OMITTED: ${estimatedBytes} BYTES EXCEEDS LIMIT]`, base64Encoded: false };
    }
    return body;
  } catch {
    return null;
  }
}

/**
 * Drain every finalized HAR entry and stream it to the desktop, counting them
 * so the popup can show live capture progress (LIST-075 observability).
 *
 * Takes an explicit recording so the LIST-027 detach path can flush a
 * recording that is being torn down, after the module-level `recording` has
 * already been cleared.
 */
async function emitFinalizedEntries(target = recording) {
  if (!target) return;
  for (const entry of target.builder.drainFinalized()) {
    target.entriesSent = (target.entriesSent || 0) + 1;
    scheduleCaptureStatePersist();
    // LIST-097: entries finalized after the socket was intentionally closed
    // would sit in the queue forever, so count them as dropped instead.
    diag.capture.har_entries_built += 1;
    if (target.bridge.closedIntentionally) {
      diag.capture.har_entries_dropped += 1;
      continue;
    }
    diag.capture.har_entries_sent += 1;
    target.bridge.send({
      type: "har.entry",
      session_id: target.sessionId,
      payload: entry
    });
  }
}

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  if (!recording || !recording.captureHar || source.tabId !== recording.tabId) return;
  const { builder, settings, tabId } = recording;

  try {
    switch (method) {
      case "Network.requestWillBeSent":
        builder.requestWillBeSent(params);
        if (params.response?.timing) builder.setResponseTiming(params.requestId, params.response.timing);
        break;
      case "Network.requestWillBeSentExtraInfo":
        builder.requestExtraInfo(params);
        break;
      case "Network.responseReceived":
        builder.responseReceived(params);
        if (params.response?.timing) builder.setResponseTiming(params.requestId, params.response.timing);
        break;
      case "Network.responseReceivedExtraInfo":
        builder.responseExtraInfo(params);
        break;
      case "Network.dataReceived":
        builder.dataReceived(params);
        break;
      case "Network.loadingFinished": {
        // LIST-079: F12-grade safe mode fetches bodies too (redacted in
        // HarBuilder); unsafe mode fetches them raw. Both capped.
        const body = (settings.captureResponseBodies || settings.captureF12Grade)
          ? await getResponseBody(tabId, params.requestId, settings.maxResponseBodyBytes)
          : null;
        builder.finish(params.requestId, params, body);
        break;
      }
      case "Network.loadingFailed":
        builder.fail(params.requestId, params);
        break;
      case "Page.frameNavigated":
        builder.frameNavigated(params);
        break;
      case "Page.loadEventFired":
        builder.loadEventFired(params);
        break;
      default:
        break;
    }
    await emitFinalizedEntries();
  } catch (error) {
    // LIST-097: keep the latest debugger-pipeline failure in the snapshot.
    diag.capture.last_error = `${method}: ${String(error)}`;
    recording.bridge.send({
      type: "recorder.error",
      session_id: recording.sessionId,
      payload: { stage: "debugger-event", method, message: String(error) }
    });
  }
});

// --- LIST-027: capture-gap detection, recovery, and honest finalization -----

/** How many times to try re-attaching the debugger after a detach. */
const REATTACH_MAX_ATTEMPTS = 6;
/** Backoff base; attempt n waits n * this, i.e. 0.75s, 1.5s, ... 4.5s. */
const REATTACH_BACKOFF_MS = 750;

/**
 * Detach reasons that can never be recovered, so there is no point retrying.
 * Everything else (notably `replaced_with_devtools` and `canceled_by_user`)
 * is treated as transient: the user may close DevTools again, and until they
 * do the re-attach simply fails and we back off.
 */
function isTerminalDetachReason(reason) {
  return reason === "target_closed" || reason === "render_process_gone";
}

/**
 * Build the HAR `log.creator` block.
 *
 * Two warnings can appear in `comment`, and both are deliberately loud
 * because anyone reading the archive later needs to know:
 *   - UNSAFE FULL CAPTURE — bodies recorded and redaction disabled.
 *   - INCOMPLETE CAPTURE  — at least one debugger detach dropped traffic.
 * A HAR that lost requests must never look complete (LIST-027).
 */
function harCreator(current) {
  const warnings = [];
  if (current.settings.captureResponseBodies) {
    warnings.push("UNSAFE FULL CAPTURE: bodies recorded, redaction disabled — contains live credentials");
  }
  if (current.gaps.length) {
    const detail = current.gaps
      .map((gap) => `${gap.reason} at ${gap.detached_at}${gap.recovered_at ? ` (recovered ${gap.recovered_at})` : " (never recovered)"}`)
      .join("; ");
    warnings.push(
      `INCOMPLETE CAPTURE: the CDP debugger detached ${current.gaps.length} time(s), ` +
      `so requests during the gap(s) are MISSING from this archive — ${detail}`
    );
  }
  return {
    name: "Flow Chrome Extension",
    version: "1.7.7",
    ...(warnings.length ? { comment: warnings.join(" | ") } : {})
  };
}

/**
 * Close out a recording whose capture cannot continue.
 *
 * Still sends the full, normal shutdown sequence — `har.complete` (with the
 * truncation marker), `browser.capture.stop`, and `session.stop` when we own
 * the session — so the desktop finalizes a real Flow bundle instead of
 * leaving a half-written one. Before LIST-027 none of this happened and the
 * desktop fell back to writing a HAR whose creator claimed nothing was wrong.
 */
async function finalizeAfterLostCapture(current, reason) {
  // Flush anything the builder still holds so in-flight requests are not
  // thrown away on top of the ones already lost.
  current.builder.finalizeOpen(`debugger detached: ${reason}`);
  await emitFinalizedEntries(current);

  current.bridge.send({
    type: "har.complete",
    session_id: current.sessionId,
    payload: { pages: current.builder.getPages(), creator: harCreator(current) }
  });
  current.bridge.send({
    type: "browser.capture.stop",
    session_id: current.sessionId,
    payload: {
      started_at: current.startedAt,
      stopped_at: new Date().toISOString(),
      incomplete: true,
      gaps: current.gaps
    }
  });
  if (current.ownsSession) {
    current.bridge.send({ type: "session.stop", session_id: current.sessionId, payload: {} });
  }

  if (recording === current) recording = null;
  updateActionBadge();
  setTimeout(() => current.bridge.close(), 300);
  await chrome.storage.session.remove("recordingStatus");
}

/**
 * Try to re-attach the debugger and re-enable the domains we depend on.
 * Returns true on success. Failure is expected while DevTools holds the tab.
 */
async function tryReattach(current) {
  await chrome.debugger.attach({ tabId: current.tabId }, "1.3");
  await debuggerCommand(current.tabId, "Network.enable", {
    maxTotalBufferSize: 100000000,
    maxResourceBufferSize: 10000000,
    maxPostDataSize: current.settings.captureRequestBodies ? 65536 : 0
  });
  await debuggerCommand(current.tabId, "Page.enable");
  return true;
}

/**
 * Handle one detach: record the gap, tell the desktop, then either recover or
 * finalize honestly. Never throws — a failure here must not strand the
 * session in a state where the user thinks they are still recording.
 */
async function handleDetach(current, reason) {
  const gap = { reason, detached_at: new Date().toISOString(), recovered_at: null, attempts: 0 };
  current.attached = false;
  current.gaps.push(gap);
  updateActionBadge();
  scheduleCaptureStatePersist();

  // Unknown authenticated message types are recorded by the desktop as
  // generic browser timeline events, so this shows up in events.jsonl (and
  // therefore in the List and flow.json) without a desktop change.
  current.bridge.send({
    type: "browser.capture.degraded",
    session_id: current.sessionId,
    payload: { reason, detached_at: gap.detached_at, recoverable: !isTerminalDetachReason(reason) }
  });
  // Keep the legacy event so anything already watching for it still fires.
  current.bridge.send({
    type: "browser.capture.detached",
    session_id: current.sessionId,
    payload: { reason }
  });
  await chrome.storage.session.set({ recordingStatus: status() }).catch(() => {});

  if (isTerminalDetachReason(reason)) {
    await finalizeAfterLostCapture(current, reason);
    return;
  }

  for (let attempt = 1; attempt <= REATTACH_MAX_ATTEMPTS; attempt++) {
    // Bail out if the user stopped the recording while we were backing off.
    if (recording !== current) return;
    await new Promise((resolve) => setTimeout(resolve, attempt * REATTACH_BACKOFF_MS));
    if (recording !== current) return;
    gap.attempts = attempt;
    try {
      await tryReattach(current);
      current.attached = true;
      updateActionBadge();
      scheduleCaptureStatePersist();
      // LIST-097: recovery clears the detach error the listener recorded.
      diag.capture.debugger_attached = true;
      diag.capture.last_error = null;
      gap.recovered_at = new Date().toISOString();
      current.bridge.send({
        type: "browser.capture.reattached",
        session_id: current.sessionId,
        payload: { reason, attempts: attempt, recovered_at: gap.recovered_at, gap_ms: Date.parse(gap.recovered_at) - Date.parse(gap.detached_at) }
      });
      await chrome.storage.session.set({ recordingStatus: status() }).catch(() => {});
      console.warn(`Flow: debugger re-attached after ${attempt} attempt(s) (${reason}). Requests during the gap were NOT captured.`);
      return;
    } catch (error) {
      console.info(`Flow: re-attach attempt ${attempt}/${REATTACH_MAX_ATTEMPTS} failed (${reason}):`, String(error.message || error));
    }
  }

  console.warn(`Flow: giving up after ${REATTACH_MAX_ATTEMPTS} re-attach attempts (${reason}); finalizing an INCOMPLETE HAR.`);
  await finalizeAfterLostCapture(current, reason);
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (!recording || source.tabId !== recording.tabId) {
    // No in-memory capture: the worker may have restarted after the detach.
    // Drop any persisted state for this tab so the next worker start does not
    // try to resume a dead capture (LIST-075).
    chrome.storage.session.get(CAPTURE_STATE_KEY).then((stored) => {
      if (stored[CAPTURE_STATE_KEY]?.tabId === source.tabId) {
        chrome.storage.session.remove(CAPTURE_STATE_KEY);
        chrome.storage.session.remove("recordingStatus");
      }
    }).catch(() => {});
    return;
  }
  // LIST-097: an unexpected detach is exactly what the diagnostics surface
  // exists for, so record it before recovery is attempted.
  diag.capture.debugger_attached = false;
  diag.capture.last_error = `debugger detached mid-capture: ${reason}`;
  const current = recording;
  handleDetach(current, reason).catch((error) => {
    // Last-resort safety net: never leave a phantom recording behind.
    console.error("Flow: detach handling failed:", error);
    if (recording === current) recording = null;
    chrome.storage.session.remove("recordingStatus").catch(() => {});
  });
});

async function stopCapture() {
  if (!recording) return status();
  const current = recording;

  if (current.captureSteps !== false) {
    await chrome.tabs.sendMessage(current.tabId, { type: "recorder.stop" }).catch(() => {});
  }
  current.builder.finalizeOpen();
  await emitFinalizedEntries(current);

  current.bridge.send({
    type: "har.complete",
    session_id: current.sessionId,
    payload: {
      pages: current.builder.getPages(),
      // harCreator() carries both warnings: the unsafe-capture flag and, since
      // LIST-027, the INCOMPLETE CAPTURE marker when a debugger detach dropped
      // traffic. A normal stop after a recovered gap is still an incomplete
      // archive and says so.
      creator: harCreator(current)
    }
  });

  current.bridge.send({
    type: "browser.capture.stop",
    session_id: current.sessionId,
    payload: {
      started_at: current.startedAt,
      stopped_at: new Date().toISOString(),
      ...(current.gaps.length ? { incomplete: true, gaps: current.gaps } : {})
    }
  });

  if (current.ownsSession) {
    current.bridge.send({ type: "session.stop", session_id: current.sessionId, payload: {} });
  }

  recording = null;
  updateActionBadge();
  await persistCaptureState();
  // Only attached when the HAR toggle was on (LIST-089).
  if (current.captureHar !== false) {
    await chrome.debugger.detach({ tabId: current.tabId }).catch(() => {});
  }
  // Flush-before-close (LIST-075): the old code closed the socket 300 ms
  // after the final sends; when the socket was mid-RECONNECT those sends sat
  // in the queue and close() dropped them — the tail of the HAR and
  // har.complete itself could vanish. Wait (bounded) for the queue to drain
  // through a reconnect before closing.
  await current.bridge.drain(5000).catch(() => {});
  // LIST-097: final report (capture now inactive, counters final) before
  // the socket closes.
  diag.capture.active = false;
  diag.capture.debugger_attached = false;
  await reportDiagnostics(current.bridge).catch(() => {});
  current.bridge.close();
  await chrome.storage.session.remove("recordingStatus");
  console.info(`Flow: browser capture stopped (session ${current.sessionId}, ${current.entriesSent || 0} HAR entries sent)`);
  return status();
}

function status() {
  return {
    recording: Boolean(recording),
    sessionId: recording?.sessionId || null,
    tabId: recording?.tabId || null,
    startedAt: recording?.startedAt || null,
    // LIST-027: surfaced so the popup can warn the user that the archive
    // already has a hole in it, rather than showing a clean "Recording".
    attached: recording ? recording.attached : null,
    captureGaps: recording ? recording.gaps.length : 0,
    // Live HAR entry count (LIST-075): the popup shows it so "recording but
    // zero network traffic" is visible instead of silent.
    harEntries: recording?.entriesSent || 0
  };
}

/* --- Desktop-driven capture (LIST-079 control channel) -------------------------
   A persistent, dedicated LocalBridge ("control") receives the desktop's
   session lifecycle broadcasts. Starting a recording from the DESKTOP (UI,
   tray, hotkey, REST) auto-starts browser capture on the active tab;
   stopping it there stops the capture. The session's capture toggles ride
   in the broadcast payload, so a HAR-off session never attaches the
   debugger and a steps-off session never injects the content recorder. */

const CHROMIUM_BROWSER = /Edg\//.test(navigator.userAgent)
  ? "edge"
  : (globalThis.navigator?.brave ? "brave" : "chrome");
const originTabs = new Map();
const observedGenerations = new Map();
let agentExecutor = null;
let control = null;
const ACTIVE_AGENT_RUNS_KEY = "activeAgentRuns";
const CHAT_PENDING_RUN_KEY = "agentChatPendingRunV1";

async function rememberAgentRun(runId, tabId) {
  const clientId = await getClientId();
  const stored = await chrome.storage.local.get({ [ACTIVE_AGENT_RUNS_KEY]: {} });
  const activeAgentRuns = stored[ACTIVE_AGENT_RUNS_KEY] || {};
  activeAgentRuns[runId] = {
    tabId,
    runtimeId: chrome.runtime.id,
    clientId,
    browser: CHROMIUM_BROWSER,
  };
  await chrome.storage.local.set({ [ACTIVE_AGENT_RUNS_KEY]: activeAgentRuns });
  originTabs.set(runId, tabId);
}

async function forgetAgentRun(runId) {
  originTabs.delete(runId);
  const stored = await chrome.storage.local.get({ [ACTIVE_AGENT_RUNS_KEY]: {} });
  const activeAgentRuns = stored[ACTIVE_AGENT_RUNS_KEY] || {};
  delete activeAgentRuns[runId];
  await chrome.storage.local.set({ [ACTIVE_AGENT_RUNS_KEY]: activeAgentRuns });
}

async function restoreAgentRuns() {
  const clientId = await getClientId();
  const stored = await chrome.storage.local.get({ [ACTIVE_AGENT_RUNS_KEY]: {} });
  const activeAgentRuns = stored[ACTIVE_AGENT_RUNS_KEY] || {};
  const retained = {};
  for (const [runId, entry] of Object.entries(activeAgentRuns)) {
    if (entry.runtimeId !== chrome.runtime.id || entry.clientId !== clientId || entry.browser !== CHROMIUM_BROWSER) continue;
    const tab = await chrome.tabs.get(Number(entry.tabId)).catch(() => null);
    if (!tab?.id) continue;
    originTabs.set(runId, tab.id);
    retained[runId] = entry;
  }
  await chrome.storage.local.set({ [ACTIVE_AGENT_RUNS_KEY]: retained });
  return Object.keys(retained);
}

async function reconcileAgentRuns() {
  for (const runId of await restoreAgentRuns()) {
    control?.send({ type: "agent.run.status", payload: { run_id: runId } });
  }
}

/** True when a content script can run in the tab. Extensions cannot inject
 *  into browser-internal pages, the Web Store, view-source, or the file
 *  scheme without an explicit opt-in. */
function scriptableUrl(url = "") {
  return /^https?:\/\//i.test(url)
    && !/^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url);
}

/* LIST-190: chat has to work from ANY page. Refusing the run when the active
   tab was brave://newtab, chrome://settings, or a devtools window meant the
   prompt never reached the provider and the only trace was an error paragraph
   scrolled out of sight above the chat panel — no reply, no automation. The
   tab is still resolved (navigate/tab_open work fine on a restricted tab, and
   most asks navigate away first); only the page-scripting tools refuse, with a
   message the model can act on. */
async function originTabForRun(runId) {
  const known = originTabs.get(runId);
  if (known != null) return known;
  const tabs = (await chrome.tabs.query({ active: true, windowType: "normal" }))
    .filter((candidate) => candidate.id != null)
    .sort((left, right) => Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0));
  const tab = tabs.find((candidate) => scriptableUrl(candidate.url || "")) || tabs[0];
  if (!tab?.id) throw new Error("No active browser tab is available for automation");
  await rememberAgentRun(runId, tab.id);
  return tab.id;
}

async function waitForTab(tabId, timeoutMs = 15_000) {
  const current = await chrome.tabs.get(tabId);
  if (current.status === "complete") return current;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("Browser navigation timed out"));
    }, timeoutMs);
    const listener = (updatedId, change, tab) => {
      if (updatedId !== tabId || change.status !== "complete") return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(tab);
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
}

/** Single choke point for every content-script call, so the "this page cannot
 *  be scripted" answer is stated once, in terms the model can recover from. */
async function pageMessage(tabId, message, frameId = 0) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!scriptableUrl(tab?.url || "")) {
    throw new Error(`policy: ${tab?.url || "this page"} does not allow extension scripting; navigate or tab_open to an https URL first, then observe`);
  }
  let response;
  try {
    response = await chrome.tabs.sendMessage(tabId, message, { frameId });
  } catch (error) {
    if (message.type === "agent.page_action" && /back\/forward cache|message (?:port|channel) (?:is )?closed/i.test(String(error?.message || error))) {
      throw new Error("outcome_unknown: The page closed the action response. Observe the page before deciding what to do next. Do not repeat the action automatically.");
    }
    if (message.type !== "agent.observe" || !/Receiving end does not exist/i.test(String(error?.message || error))) throw error;
    FlowControlAccess.assertAllowed(await getSettings());
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
    if (!scriptableUrl(frame?.url || "")) throw new Error("policy: This frame does not allow extension scripting.");
    // Restore only the shipped page listener for a read. Never replay an action.
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ["agent-cursor.js", "agent-content.js"] });
    response = await chrome.tabs.sendMessage(tabId, message, { frameId });
  }
  if (response?.error) throw new Error(`${response.error.code || "executor"}: ${response.error.message || "page action failed"}`);
  return response;
}

async function observeAgentTab(runId) {
  FlowControlAccess.assertAllowed(await getSettings());
  const tabId = await originTabForRun(runId);
  const listed = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  const frames = (listed?.length ? listed : [{ frameId: 0, parentFrameId: -1 }])
    .sort((left, right) => (left.frameId === 0 ? -1 : right.frameId === 0 ? 1 : left.frameId - right.frameId));
  for (const key of observedGenerations.keys()) {
    if (key.startsWith(`${tabId}:`)) observedGenerations.delete(key);
  }
  const observations = [];
  const frameErrors = [];
  for (const frame of frames.slice(0, 8)) {
    try {
      const result = await pageMessage(tabId, { type: "agent.observe" }, frame.frameId);
      observedGenerations.set(`${tabId}:${frame.frameId}`, result.generation);
      observations.push({ frame_id: frame.frameId, parent_frame_id: frame.parentFrameId, result });
    } catch (error) {
      if (frame.frameId === 0) throw error;
      frameErrors.push({
        frame_id: frame.frameId,
        parent_frame_id: frame.parentFrameId,
        error: String(error?.message || error),
      });
    }
  }
  return globalThis.ListeriaAWSAgentCore.mergeFrameObservations(observations, {
    total_frames: frames.length,
    frame_errors: frameErrors,
  });
}

async function withDebugger(tabId, operation) {
  const alreadyAttached = recording?.tabId === tabId && recording?.attached;
  if (!alreadyAttached) await chrome.debugger.attach({ tabId }, "1.3");
  try {
    return await operation();
  } finally {
    if (!alreadyAttached) await chrome.debugger.detach({ tabId }).catch(() => {});
  }
}

async function uploadFiles(tabId, reference, paths, frameId = 0) {
  if (frameId !== 0) {
    throw new Error("unsupported_frame: upload_choose is unavailable for child-frame file inputs");
  }
  if (!reference || !Array.isArray(paths) || !paths.length || paths.length > 20) {
    throw new Error("invalid_request: upload_choose requires a ref and one to twenty file paths");
  }
  return withDebugger(tabId, async () => {
    await debuggerCommand(tabId, "DOM.enable");
    const escaped = JSON.stringify(String(reference));
    const evaluated = await debuggerCommand(tabId, "Runtime.evaluate", {
      expression: `document.querySelector('[data-listeriaaws-agent-ref=' + CSS.escape(${escaped}) + ']')`,
      returnByValue: false,
    });
    const objectId = evaluated?.result?.objectId;
    if (!objectId) throw new Error("stale_element: file input reference is no longer available");
    // DOM.requestNode gives no valid nodeId unless DOM.getDocument ran first; objectId needs neither.
    await debuggerCommand(tabId, "DOM.setFileInputFiles", {
      objectId,
      files: paths.map((path) => String(path)).slice(0, 20),
    });
    return { dispatched: true, target: reference, result: { file_count: paths.length } };
  });
}

async function executeAgentTool(request) {
  FlowControlAccess.assertAllowed(await getSettings());
  const tabId = await originTabForRun(request.run_id);
  const args = request.arguments || {};
  const pageTools = new Set(["observe", "click", "double_click", "hover", "focus", "type", "clear", "select", "press", "scroll", "wait"]);
  if (pageTools.has(request.tool)) {
    if (request.tool === "observe") {
      return { dispatched: true, result: await observeAgentTab(request.run_id) };
    }
    const frameId = Number.isInteger(args.frame_id) ? args.frame_id : 0;
    return pageMessage(tabId, { type: "agent.page_action", action: request.tool, arguments: args }, frameId);
  }
  switch (request.tool) {
    case "navigate": {
      const url = new URL(FlowControlAccess.webUrl(args.url));
      await chrome.tabs.update(tabId, { url: url.href, active: true });
      return { dispatched: true, target: url.href, result: await waitForTab(tabId) };
    }
    case "reload": await chrome.tabs.reload(tabId); await waitForTab(tabId); break;
    case "back": await chrome.tabs.goBack(tabId); await waitForTab(tabId); break;
    case "forward": await chrome.tabs.goForward(tabId); await waitForTab(tabId); break;
    case "screenshot": {
      const tab = await chrome.tabs.get(tabId);
      const active = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      if (active.length !== 1 || active[0].id !== tabId) throw new Error("policy: The requested tab is not the active tab. No screenshot was captured.");
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      const after = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      if (after.length !== 1 || after[0].id !== tabId) throw new Error("policy: The active tab changed. The screenshot was discarded.");
      return { dispatched: true, result: { data_url: dataUrl } };
    }
    case "tab_list": return { dispatched: true, result: await chrome.tabs.query({}) };
    case "tab_open": {
      const created = await chrome.tabs.create({ url: FlowControlAccess.webUrl(args.url, true), active: args.active !== false });
      await rememberAgentRun(request.run_id, created.id);
      return { dispatched: true, target: created.id, result: created };
    }
    case "tab_select": {
      const selected = await chrome.tabs.update(Number(args.id), { active: true });
      await rememberAgentRun(request.run_id, selected.id);
      return { dispatched: true, target: selected.id, result: selected };
    }
    case "tab_close": await chrome.tabs.remove(Number(args.id ?? tabId)); break;
    case "window_list": return { dispatched: true, result: await chrome.windows.getAll({ populate: true }) };
    case "window_open": return { dispatched: true, result: await chrome.windows.create({ url: FlowControlAccess.webUrl(args.url, true), focused: false }) };
    case "download": return { dispatched: true, result: { download_id: await chrome.downloads.download({ url: FlowControlAccess.webUrl(args.url), filename: args.filename, saveAs: Boolean(args.save_as) }) } };
    case "upload_choose": return uploadFiles(tabId, args.ref, args.paths, Number(args.frame_id) || 0);
    default: throw new Error(`unsupported_tool: ${request.tool}`);
  }
  return { dispatched: true, target: tabId, result: await chrome.tabs.get(tabId).catch(() => null) };
}

async function observeAgentRequest(request) {
  FlowControlAccess.assertAllowed(await getSettings());
  if (!["navigate", "tab_list", "tab_open", "tab_select", "tab_close", "window_list", "window_open"].includes(request.tool)) {
    return observeAgentTab(request.run_id);
  }
  const tabId = await originTabForRun(request.run_id);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return { url: tab?.url || "", title: tab?.title || "", generation: "" };
}

async function ensureAgentExecutor() {
  if (agentExecutor) return agentExecutor;
  const clientId = await getClientId();
  agentExecutor = globalThis.ListeriaAWSAgentCore.createExecutor({
    scope: { clientId, runtimeId: chrome.runtime.id },
    currentGeneration: (request) => {
      const tabId = originTabs.get(request.run_id);
      const frameId = Number.isInteger(request.arguments?.frame_id) ? request.arguments.frame_id : 0;
      return observedGenerations.get(`${tabId}:${frameId}`);
    },
    observe: observeAgentRequest,
    execute: executeAgentTool,
  });
  return agentExecutor;
}

function agentError(error) {
  const message = String(error?.message || error);
  const prefix = message.split(":", 1)[0];
  const code = ({
    timeout: "timeout", stale_element: "stale_element", scope_violation: "policy",
    invalid_request: "policy", policy: "policy", verification_failed: "verification", outcome_unknown: "outcome_unknown",
  })[prefix] || "executor";
  return { code, message, retryable: ["timeout", "stale_element", "executor"].includes(code) };
}

async function handleAgentToolRequest(request) {
  try {
    FlowControlAccess.assertAllowed(await getSettings());
    const result = await (await ensureAgentExecutor()).execute(request);
    control?.sendAgentResult({
      protocol_version: 2,
      run_id: request.run_id,
      action_id: request.action_id,
      result,
      error: null,
      verified: Boolean(result.verified),
      attempt: 1,
    });
  } catch (error) {
    control?.sendAgentResult({
      protocol_version: 2,
      run_id: request.run_id,
      action_id: request.action_id,
      result: null,
      error: agentError(error),
      verified: false,
      attempt: 1,
    });
  }
}
/** Bounded re-auth guard: at most one re-pair attempt per minute. */
let lastReauthAt = 0;

/** LIST-079a: the desktop rejected our token (rotated at app restart).
 *  Clear it and run ONE bounded re-pair; remembered clients re-pair
 *  silently. Without this the reconnect loop spun forever on a dead token. */
async function handleAuthFailure() {
  const now = Date.now();
  if (now - lastReauthAt < 60000) return;
  lastReauthAt = now;
  // LIST-097: the stale-token event is a first-class diagnostics signal.
  diag.auth_failures += 1;
  diag.last_auth_failure_at = new Date().toISOString();
  diag.paired = false;
  persistDiagCounters();
  console.info("Flow: bridge token rejected (stale after desktop restart); clearing it and re-pairing once");
  await chrome.storage.local.set({ bridgeToken: "" });
  control = null; // the failed socket already closed itself
  autoPairAttempted = false;
  await maybeAutoPair("stale token rejected");
}

/** Auto-start capture when the DESKTOP starts a session. */
async function onDesktopSessionStarted(message) {
  if (recording) return; // already capturing (e.g. this extension started it)
  const sessionSettings = message?.payload?.settings || {};
  const captureHar = sessionSettings.capture_network_har !== false;
  const captureSteps = sessionSettings.capture_browser_steps !== false;
  if (!captureHar && !captureSteps) return;
  // Active tab of the last focused NORMAL window (popup/devtools windows
  // excluded); internal pages are skipped rather than erroring.
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: "normal" });
  if (!tab?.id || /^(chrome|edge|brave|about|devtools):/i.test(tab.url || "")) return;
  try {
    await startCapture(tab.id, { captureHar, captureSteps });
    console.info(`Flow: joined desktop session ${message.session_id} on tab ${tab.id}`);
  } catch (error) {
    console.info("Flow: could not auto-join desktop session:", String(error?.message || error));
  }
}

/** Stop capture when the DESKTOP stops the session we joined. */
async function onDesktopSessionStopped(message) {
  if (!recording) return;
  if (message?.session_id && recording.sessionId !== message.session_id) return;
  try { await stopCapture(); } catch (error) {
    console.warn("Flow: error stopping capture after desktop stop:", String(error?.message || error));
  }
}

/** Maintain the control connection: (re)create it when absent or when the
 *  token changed (re-pair), then follow an already-active session. */
let controlRevision = 0;
async function ensureControl() {
  const revision = ++controlRevision;
  const settings = await getSettings();
  if (revision !== controlRevision) return;
  if (control && (!settings.bridgeToken || control.token !== settings.bridgeToken || control.url !== settings.bridgeUrl)) {
    control.close();
    control = null;
  }
  if (!settings.bridgeToken || control) return;
  const clientId = await getClientId();
  if (revision !== controlRevision) return;
  const bridge = new LocalBridge(settings.bridgeUrl, settings.bridgeToken, {
    clientId,
    runtimeId: chrome.runtime.id,
    browser: CHROMIUM_BROWSER,
  });
  bridge.onAuthFailure = () => handleAuthFailure();
  bridge.onReconnectAttempt = noteReconnectAttempt;
  bridge.onEvent = (message) => {
    switch (message?.type) {
      case "session.started": onDesktopSessionStarted(message); break;
      case "session.stopped": onDesktopSessionStopped(message); break;
      case "diagnostics.query": reportDiagnostics(control).catch(() => {}); break;
      case "agent.tool.request": handleAgentToolRequest(message.payload); break;
      case "agent.run.completed":
      case "agent.run.failed":
      case "agent.run.rejected":
        forgetAgentRun(message.payload?.run_id).catch(() => {});
        chrome.runtime.sendMessage({ type: "agent.event", message }).catch(() => {});
        break;
      case "agent.run.status.result": {
        const snapshot = message.payload;
        if (snapshot && ["completed", "failed", "cancelled", "missing"].includes(snapshot.state)) {
          forgetAgentRun(snapshot.run_id).catch(() => {});
        }
        chrome.runtime.sendMessage({ type: "agent.event", message }).catch(() => {});
        break;
      }
      default:
        if (String(message?.type || "").startsWith("agent.")) {
          chrome.runtime.sendMessage({ type: "agent.event", message }).catch(() => {});
        }
    }
  };
  control = bridge; // assigned before connect so reconnects keep working
  try {
    await bridge.connect();
    // Mid-session join: a desktop session may already be recording.
    const ready = await bridge.waitForReady(8000).catch(() => null);
    if (control !== bridge) return;
    if (ready) {
      // LIST-097: report on every (re)established control channel.
      reportDiagnostics(bridge).catch(() => {});
      reconcileAgentRuns().catch(() => {});
      if (ready.session_id) {
        onDesktopSessionStarted({ session_id: ready.session_id, payload: { settings: ready.settings || {} } });
      }
    }
  } catch {
    // Desktop not running / not ready: the socket's own reconnect loop
    // retries; the control channel simply stays quiet until then.
  }
}
ensureControl().catch(() => {});

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [runId, originTabId] of originTabs) {
    if (originTabId !== tabId) continue;
    control?.send({ type: "agent.run.cancel", payload: { run_id: runId } });
    forgetAgentRun(runId).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "dom.event" && recording && sender.tab?.id === recording.tabId) {
    diag.capture.browser_events_sent += 1; // LIST-097
    rememberRecentStep(message.payload, message.occurred_at).catch(() => {});
    recording.bridge.send({
      type: "browser.action",
      session_id: recording.sessionId,
      occurred_at: message.occurred_at,
      payload: message.payload
    });
    sendResponse({ ok: true });
    return false;
  }

  const task = (async () => {
    switch (message?.type) {
      case "capture.start": return startCapture(message.tabId, { sessionName: message.sessionName || "" });
      case "capture.stop": return stopCapture();
      case "capture.status": return status();
      case "pair.start": {
        // GUI pairing flow (LIST-007): shared by the popup button and the
        // popup's automatic on-open pairing (LIST-029).
        return pairWithDesktop();
      }
      case "settings.get": return getSettings();
      // LIST-097: the popup's collapsed Diagnostics section renders this.
      case "diagnostics.get": return diagSnapshot();
      case "steps.recent": {
        await recentStepsReady;
        return recentSteps.slice().reverse();
      }
      case "agent.run.start": {
        await ensureControl();
        if (!control) throw new Error("Pair the extension with Flow first");
        const runId = crypto.randomUUID();
        const tabId = await originTabForRun(runId);
        if (message.chatRun === true) {
          await chrome.storage.local.set({ [CHAT_PENDING_RUN_KEY]: { runId, tabId } });
        }
        control.send({
          type: "agent.run.start",
          payload: {
            protocol_version: 2,
            run_id: runId,
            scope: {
              kind: "extension_browser",
              runtime_id: chrome.runtime.id,
              client_id: await getClientId(),
              browser: CHROMIUM_BROWSER,
            },
            provider: message.provider || "kiro",
            prompt: String(message.prompt || ""),
          },
        });
        return { runId, tabId, browser: CHROMIUM_BROWSER };
      }
      case "agent.run.cancel":
        control?.send({ type: "agent.run.cancel", payload: { run_id: message.runId } });
        return { runId: message.runId };
      case "agent.run.status":
        control?.send({ type: "agent.run.status", payload: { run_id: message.runId } });
        return { runId: message.runId };
      case "agent.confirmation.result":
        control?.send({
          type: "agent.confirmation.result",
          payload: {
            run_id: message.runId,
            confirmation_id: message.confirmationId,
            approved: Boolean(message.approved),
          },
        });
        return { runId: message.runId };
      case "agent.settings.get":
        control?.send({ type: "agent.settings.get", payload: {} });
        return { requested: true };
      case "agent.settings.set":
        control?.send({ type: "agent.settings.set", payload: message.settings || {} });
        return { requested: true };
      case "agent.secret.write":
      case "agent.secret.clear":
        control?.send({ type: message.type, payload: message.payload || {} });
        return { requested: true };
      case "sidecar.open": return openSidecar();
      case "control.access":
        FlowControlAccess.assertOwner(sender, chrome.runtime);
        await chrome.storage.local.set(FlowControlAccess.createGrant(message.duration));
        return getSettings();
      case "settings.set":
        FlowControlAccess.assertSettingsPatch(message.settings);
        await chrome.storage.local.set(message.settings || {});
        // A manually entered/changed token (Advanced section) reconnects the
        // LIST-079 control channel.
        if (message.settings && ("bridgeToken" in message.settings || "bridgeUrl" in message.settings)) await ensureControl();
        return getSettings();
      default: throw new Error(`Unknown message: ${message?.type}`);
    }
  })();

  task.then((result) => sendResponse({ ok: true, result }))
    .catch((error) => sendResponse({ ok: false, error: String(error.message || error) }));
  return true;
});
