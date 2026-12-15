/**
 * Flow Firefox extension background script.
 *
 * Firefox port of background.js (Chrome). Key differences:
 * - Uses `browser.webRequest` for HAR capture (no chrome.debugger in Firefox)
 * - Uses `browser.*` APIs (Promise-based, MV2)
 * - No debugger infobar/warnings (webRequest is transparent)
 * - Content script messaging via browser.tabs.sendMessage
 *
 * ARCHITECTURE: This replaces the Chrome service worker entirely. The DOM
 * capture (content-firefox.js) is identical in function. Only the network
 * capture mechanism changes: webRequest events → FirefoxHarBuilder → bridge.
 */

const DEFAULT_SETTINGS = {
  bridgeUrl: "ws://127.0.0.1:32146/ws",
  bridgeToken: "",
  captureRequestBodies: false,
  captureResponseBodies: false,
  captureFieldValues: false,
  // Owner consent for Crew to drive this browser. Off until set in Settings.
  ...FlowControlAccess.defaults
};

let recording = null;

function updateBadge() {
  const active = Boolean(recording);
  browser.browserAction.setBadgeText({ text: active ? "REC" : "" });
  if (active) browser.browserAction.setBadgeBackgroundColor({ color: "#dc2626" });
  browser.browserAction.setTitle({ title: active ? "Flow — recording" : "Flow — not recording" });
}
updateBadge();

async function getSettings() {
  const stored = await browser.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function getClientId() {
  const { clientId } = await browser.storage.local.get("clientId");
  if (clientId) return clientId;
  const generated = crypto.randomUUID();
  await browser.storage.local.set({ clientId: generated });
  return generated;
}

// --- Pairing (same protocol as Chrome, using shared bridge.js) ---

let pairingInFlight = null;
async function pairWithDesktop() {
  if (pairingInFlight) return pairingInFlight;
  pairingInFlight = (async () => {
    const settings = await getSettings();
    const token = await globalThis.ListeriaRequestPairing(settings.bridgeUrl, {
      clientId: await getClientId(),
      clientName: "Flow extension (Firefox)"
    });
    if ((await getSettings()).bridgeUrl !== settings.bridgeUrl) throw new Error("Pairing address changed. Request pairing again for the current address.");
    await browser.storage.local.set({ bridgeToken: token });
    ensureControl().catch(() => {});
    return getSettings();
  })();
  try { return await pairingInFlight; }
  finally { pairingInFlight = null; }
}

// Auto-pair on startup
let autoPairAttempted = false;
async function maybeAutoPair() {
  if (autoPairAttempted) return;
  autoPairAttempted = true;
  const settings = await getSettings();
  if (settings.bridgeToken) return;
  try {
    await pairWithDesktop();
    console.info("Flow Firefox: automatic pairing succeeded");
  } catch (error) {
    console.info("Flow Firefox: automatic pairing did not complete:", error.message);
  }
}
maybeAutoPair();

// --- WebSocket bridge connection ---

class SimpleBridge {
  constructor(url, token) {
    this.url = url;
    this.token = token;
    this.socket = null;
    this.queue = [];
    this.readyResolvers = [];
  }

  async connect(timeoutMs = 5000) {
    if (this.socket?.readyState === WebSocket.OPEN) return;

    await new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url);
      this.socket = socket;
      const timeout = setTimeout(() => { socket.close(); reject(new Error("Bridge timeout")); }, timeoutMs);

      socket.onopen = () => {
        clearTimeout(timeout);
        socket.send(JSON.stringify({
          type: "bridge.hello",
          occurred_at: new Date().toISOString(),
          token: this.token,
          payload: { client: "firefox-extension", protocol_version: 1 }
        }));
        this.flush();
        resolve();
      };

      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "bridge.ready") {
            for (const r of this.readyResolvers.splice(0)) r.resolve(msg);
          }
        } catch {}
      };

      socket.onerror = () => { clearTimeout(timeout); reject(new Error("Bridge connect failed")); };
      socket.onclose = () => { this.socket = null; };
    });
  }

  waitForReady(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Bridge auth timeout")), timeoutMs);
      this.readyResolvers.push({ resolve: (msg) => { clearTimeout(t); resolve(msg); } });
    });
  }

  send(message) {
    const envelope = { occurred_at: new Date().toISOString(), payload: {}, ...message };
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(envelope));
    else this.queue.push(envelope);
  }

  flush() {
    while (this.queue.length && this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(this.queue.shift()));
    }
  }

  async drain(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      this.flush();
      if (!this.queue.length && (!this.socket || this.socket.bufferedAmount === 0)) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  close() {
    this.socket?.close();
    this.socket = null;
  }
}

const originTabs = new Map();
const observedGenerations = new Map();
let agentExecutor = null;
let control = null;
const ACTIVE_AGENT_RUNS_KEY = "activeAgentRuns";
const CHAT_PENDING_RUN_KEY = "agentChatPendingRunV1";
const firefoxDiagnostics = {
  auth_failures: 0,
  last_auth_failure_at: null,
  reconnect_attempts: 0,
};

async function diagnosticSnapshot() {
  const settings = await getSettings();
  return {
    browser: "firefox",
    extension_version: browser.runtime.getManifest().version,
    paired: Boolean(settings.bridgeToken),
    auth_failures: firefoxDiagnostics.auth_failures,
    last_auth_failure_at: firefoxDiagnostics.last_auth_failure_at,
    reconnect_attempts: firefoxDiagnostics.reconnect_attempts,
    capture: {
      active: Boolean(recording),
      tab_id: recording?.tabId || null,
      session_id: recording?.sessionId || null,
      started_at: recording?.startedAt || null,
      web_request_active: Boolean(recording),
      capture_gaps: 0,
    },
  };
}

async function reportDiagnostics(bridge) {
  if (!bridge || bridge.socket?.readyState !== WebSocket.OPEN) return;
  bridge.send({ type: "client.diagnostics", payload: await diagnosticSnapshot() });
}

async function rememberAgentRun(runId, tabId) {
  const clientId = await getClientId();
  const stored = await browser.storage.local.get({ [ACTIVE_AGENT_RUNS_KEY]: {} });
  const activeAgentRuns = stored[ACTIVE_AGENT_RUNS_KEY] || {};
  activeAgentRuns[runId] = {
    tabId,
    runtimeId: browser.runtime.id,
    clientId,
    browser: "firefox",
  };
  await browser.storage.local.set({ [ACTIVE_AGENT_RUNS_KEY]: activeAgentRuns });
  originTabs.set(runId, tabId);
}

async function forgetAgentRun(runId) {
  originTabs.delete(runId);
  const stored = await browser.storage.local.get({ [ACTIVE_AGENT_RUNS_KEY]: {} });
  const activeAgentRuns = stored[ACTIVE_AGENT_RUNS_KEY] || {};
  delete activeAgentRuns[runId];
  await browser.storage.local.set({ [ACTIVE_AGENT_RUNS_KEY]: activeAgentRuns });
}

async function restoreAgentRuns() {
  const clientId = await getClientId();
  const stored = await browser.storage.local.get({ [ACTIVE_AGENT_RUNS_KEY]: {} });
  const activeAgentRuns = stored[ACTIVE_AGENT_RUNS_KEY] || {};
  const retained = {};
  for (const [runId, entry] of Object.entries(activeAgentRuns)) {
    if (entry.runtimeId !== browser.runtime.id || entry.clientId !== clientId || entry.browser !== "firefox") continue;
    const tab = await browser.tabs.get(Number(entry.tabId)).catch(() => null);
    if (!tab?.id) continue;
    originTabs.set(runId, tab.id);
    retained[runId] = entry;
  }
  await browser.storage.local.set({ [ACTIVE_AGENT_RUNS_KEY]: retained });
  return Object.keys(retained);
}

async function reconcileAgentRuns() {
  for (const runId of await restoreAgentRuns()) {
    control?.send({ type: "agent.run.status", payload: { run_id: runId } });
  }
}

async function openSidecar() {
  const url = browser.runtime.getURL("sidecar.html");
  const windows = await browser.windows.getAll({ populate: true });
  const existing = windows.find((window) => window.tabs?.some((tab) => tab.url === url));
  if (existing?.id != null) {
    await browser.windows.update(existing.id, { focused: true });
    return { windowId: existing.id, reused: true };
  }
  const created = await browser.windows.create({ url, type: "popup", width: 460, height: 760 });
  return { windowId: created.id, reused: false };
}

/** True when a content script can run in the tab. Extensions cannot inject
 *  into about:/moz-extension: pages or addons.mozilla.org. */
function scriptableUrl(url = "") {
  return /^https?:\/\//i.test(url) && !/^https?:\/\/addons\.mozilla\.org/i.test(url);
}

/* LIST-190: chat has to work from ANY page, including about:newtab and
   about:preferences. Refusing the run there meant the prompt never reached the
   provider and the operator saw no reply at all. Only page-scripting refuses
   now, with a message the model can act on. */
async function originTabForRun(runId) {
  const known = originTabs.get(runId);
  if (known != null) return known;
  const tabs = await browser.tabs.query({ active: true });
  const candidates = [];
  for (const tab of tabs) {
    const window = await browser.windows.get(tab.windowId).catch(() => null);
    if (window?.type === "normal" && tab.id != null) candidates.push(tab);
  }
  candidates.sort((left, right) => Number(right.lastAccessed || 0) - Number(left.lastAccessed || 0));
  const tab = candidates.find((candidate) => scriptableUrl(candidate.url || "")) || candidates[0];
  if (!tab?.id) throw new Error("No active Firefox tab is available for automation");
  await rememberAgentRun(runId, tab.id);
  return tab.id;
}

async function waitForTab(tabId, timeoutMs = 15_000) {
  const current = await browser.tabs.get(tabId);
  if (current.status === "complete") return current;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      browser.tabs.onUpdated.removeListener(listener);
      reject(new Error("timeout: Firefox navigation timed out"));
    }, timeoutMs);
    const listener = (updatedId, change, tab) => {
      if (updatedId !== tabId || change.status !== "complete") return;
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(listener);
      resolve(tab);
    };
    browser.tabs.onUpdated.addListener(listener);
  });
}

/** Single choke point for every content-script call, so the "this page cannot
 *  be scripted" answer is stated once, in terms the model can recover from. */
async function pageMessage(tabId, message, frameId = 0) {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!scriptableUrl(tab?.url || "")) {
    throw new Error(`policy: ${tab?.url || "this page"} does not allow extension scripting; navigate or tab_open to an https URL first, then observe`);
  }
  let response;
  try {
    response = await browser.tabs.sendMessage(tabId, message, { frameId });
  } catch (error) {
    if (message.type === "agent.page_action" && /back\/forward cache|message (?:port|channel) (?:is )?closed/i.test(String(error?.message || error))) {
      throw new Error("outcome_unknown: The page closed the action response. Observe the page before deciding what to do next. Do not repeat the action automatically.");
    }
    if (message.type !== "agent.observe" || !/Receiving end does not exist/i.test(String(error?.message || error))) throw error;
    FlowControlAccess.assertAllowed(await getSettings());
    const frame = await browser.webNavigation.getFrame({ tabId, frameId });
    if (!scriptableUrl(frame?.url || "")) throw new Error("policy: This frame does not allow extension scripting.");
    for (const file of ["agent-cursor.js", "agent-content.js"]) await browser.tabs.executeScript(tabId, { file, frameId });
    response = await browser.tabs.sendMessage(tabId, message, { frameId });
  }
  if (response?.error) throw new Error(`${response.error.code || "executor"}: ${response.error.message || "page action failed"}`);
  return response;
}

async function observeAgentTab(runId) {
  FlowControlAccess.assertAllowed(await getSettings());
  const tabId = await originTabForRun(runId);
  const listed = await browser.webNavigation.getAllFrames({ tabId }).catch(() => null);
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

async function executeAgentTool(request) {
  FlowControlAccess.assertAllowed(await getSettings());
  const tabId = await originTabForRun(request.run_id);
  const args = request.arguments || {};
  const pageTools = new Set(["observe", "click", "double_click", "hover", "focus", "type", "clear", "select", "press", "scroll", "wait"]);
  if (pageTools.has(request.tool)) {
    if (request.tool === "observe") return { dispatched: true, result: await observeAgentTab(request.run_id) };
    const frameId = Number.isInteger(args.frame_id) ? args.frame_id : 0;
    return pageMessage(tabId, { type: "agent.page_action", action: request.tool, arguments: args }, frameId);
  }
  switch (request.tool) {
    case "navigate": {
      const url = new URL(FlowControlAccess.webUrl(args.url));
      await browser.tabs.update(tabId, { url: url.href, active: true });
      return { dispatched: true, target: url.href, result: await waitForTab(tabId) };
    }
    case "reload": await browser.tabs.reload(tabId); await waitForTab(tabId); break;
    case "back": await browser.tabs.goBack(tabId); await waitForTab(tabId); break;
    case "forward": await browser.tabs.goForward(tabId); await waitForTab(tabId); break;
    case "screenshot": {
      const tab = await browser.tabs.get(tabId);
      const active = await browser.tabs.query({ active: true, windowId: tab.windowId });
      if (active.length !== 1 || active[0].id !== tabId) throw new Error("policy: The requested tab is not the active tab. No screenshot was captured.");
      const dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      const after = await browser.tabs.query({ active: true, windowId: tab.windowId });
      if (after.length !== 1 || after[0].id !== tabId) throw new Error("policy: The active tab changed. The screenshot was discarded.");
      return { dispatched: true, result: { data_url: dataUrl } };
    }
    case "tab_list": return { dispatched: true, result: await browser.tabs.query({}) };
    case "tab_open": {
      const created = await browser.tabs.create({ url: FlowControlAccess.webUrl(args.url, true), active: args.active !== false });
      await rememberAgentRun(request.run_id, created.id);
      return { dispatched: true, target: created.id, result: created };
    }
    case "tab_select": {
      const selected = await browser.tabs.update(Number(args.id), { active: true });
      await rememberAgentRun(request.run_id, selected.id);
      return { dispatched: true, target: selected.id, result: selected };
    }
    case "tab_close": await browser.tabs.remove(Number(args.id ?? tabId)); break;
    case "window_list": return { dispatched: true, result: await browser.windows.getAll({ populate: true }) };
    case "window_open": return { dispatched: true, result: await browser.windows.create({ url: FlowControlAccess.webUrl(args.url, true), focused: false }) };
    case "download": return { dispatched: true, result: { download_id: await browser.downloads.download({ url: FlowControlAccess.webUrl(args.url), filename: args.filename, saveAs: Boolean(args.save_as) }) } };
    case "upload_choose": throw new Error("executor: Firefox requires the operator to choose files in its native picker");
    default: throw new Error(`unsupported_tool: ${request.tool}`);
  }
  return { dispatched: true, target: tabId, result: await browser.tabs.get(tabId).catch(() => null) };
}

async function observeAgentRequest(request) {
  FlowControlAccess.assertAllowed(await getSettings());
  if (!["navigate", "tab_list", "tab_open", "tab_select", "tab_close", "window_list", "window_open"].includes(request.tool)) {
    return observeAgentTab(request.run_id);
  }
  const tabId = await originTabForRun(request.run_id);
  const tab = await browser.tabs.get(tabId).catch(() => null);
  return { url: tab?.url || "", title: tab?.title || "", generation: "" };
}

async function ensureAgentExecutor() {
  if (agentExecutor) return agentExecutor;
  const clientId = await getClientId();
  agentExecutor = globalThis.ListeriaAWSAgentCore.createExecutor({
    scope: { clientId, runtimeId: browser.runtime.id },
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
  const code = ({ timeout: "timeout", stale_element: "stale_element", scope_violation: "policy", invalid_request: "policy", policy: "policy", verification_failed: "verification", outcome_unknown: "outcome_unknown" })[prefix] || "executor";
  return { code, message, retryable: ["timeout", "stale_element", "executor"].includes(code) };
}

async function handleAgentToolRequest(request) {
  try {
    FlowControlAccess.assertAllowed(await getSettings());
    const result = await (await ensureAgentExecutor()).execute(request);
    control?.sendAgentResult({ protocol_version: 2, run_id: request.run_id, action_id: request.action_id, result, error: null, verified: Boolean(result.verified), attempt: 1 });
  } catch (error) {
    control?.sendAgentResult({ protocol_version: 2, run_id: request.run_id, action_id: request.action_id, result: null, error: agentError(error), verified: false, attempt: 1 });
  }
}

let controlRevision = 0;
async function ensureControl() {
  const revision = ++controlRevision;
  const settings = await getSettings();
  if (revision !== controlRevision) return;
  if (control && (!settings.bridgeToken || control.token !== settings.bridgeToken || control.url !== settings.bridgeUrl)) { control.close(); control = null; }
  if (!settings.bridgeToken || control) return;
  const clientId = await getClientId();
  if (revision !== controlRevision) return;
  const bridge = new globalThis.ListeriaLocalBridge(settings.bridgeUrl, settings.bridgeToken, {
    clientId, runtimeId: browser.runtime.id, browser: "firefox",
  });
  bridge.onAuthFailure = async () => {
    firefoxDiagnostics.auth_failures += 1;
    firefoxDiagnostics.last_auth_failure_at = new Date().toISOString();
    await browser.storage.local.set({ bridgeToken: "" });
    control = null;
  };
  bridge.onReconnectAttempt = () => { firefoxDiagnostics.reconnect_attempts += 1; };
  bridge.onEvent = (message) => {
    switch (message?.type) {
      case "diagnostics.query": reportDiagnostics(control).catch(() => {}); break;
      case "agent.tool.request": handleAgentToolRequest(message.payload); break;
      case "agent.run.completed":
      case "agent.run.failed":
      case "agent.run.rejected":
        forgetAgentRun(message.payload?.run_id).catch(() => {});
        browser.runtime.sendMessage({ type: "agent.event", message }).catch(() => {});
        break;
      case "agent.run.status.result": {
        const snapshot = message.payload;
        if (snapshot && ["completed", "failed", "cancelled", "missing"].includes(snapshot.state)) {
          forgetAgentRun(snapshot.run_id).catch(() => {});
        }
        browser.runtime.sendMessage({ type: "agent.event", message }).catch(() => {});
        break;
      }
      default:
        if (String(message?.type || "").startsWith("agent.")) browser.runtime.sendMessage({ type: "agent.event", message }).catch(() => {});
    }
  };
  control = bridge;
  await bridge.connect().catch(() => {});
  const ready = await bridge.waitForReady(8000).catch(() => null);
  if (control !== bridge) return;
  if (ready) {
    await reportDiagnostics(bridge).catch(() => {});
    reconcileAgentRuns().catch(() => {});
  }
}

ensureControl().catch(() => {});

browser.tabs.onRemoved.addListener((tabId) => {
  for (const [runId, originTabId] of originTabs) {
    if (originTabId !== tabId) continue;
    control?.send({ type: "agent.run.cancel", payload: { run_id: runId } });
    forgetAgentRun(runId).catch(() => {});
  }
});

// --- Recording control ---

async function startCapture() {
  if (recording) return status();
  const settings = await getSettings();
  if (!settings.bridgeToken) throw new Error("Enter the pairing token from the desktop app");

  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error("No active browser tab");
  if (/^(about|moz-extension|chrome):/i.test(tab.url || "")) {
    throw new Error("Internal browser pages cannot be recorded");
  }

  const bridge = new SimpleBridge(settings.bridgeUrl, settings.bridgeToken);
  const readyPromise = bridge.waitForReady();
  await bridge.connect();
  const ready = await readyPromise;

  const sessionId = ready.session_id || crypto.randomUUID();
  const ownsSession = !ready.session_id;
  const builder = new FirefoxHarBuilder({
    captureRequestBodies: settings.captureRequestBodies || settings.captureResponseBodies,
    // This legacy setting now means unsafe REQUEST bodies only. Firefox's
    // webRequest API path does not pretend to capture response bodies.
    unsafe: settings.captureResponseBodies
  });

  // Register webRequest listeners for the recorded tab. Keep the EXACT
  // function objects: Firefox removeListener only removes the same reference
  // that was added. The old anonymous wrappers leaked on every stop/restart.
  const filter = { urls: ["<all_urls>"], tabId: tab.id };
  const requestBodyOpt = settings.captureRequestBodies ? ["requestBody"] : [];
  const listeners = {
    beforeRequest: (details) => builder.onBeforeRequest(details),
    sendHeaders: (details) => builder.onSendHeaders(details),
    headersReceived: (details) => builder.onHeadersReceived(details),
    completed: (details) => { builder.onCompleted(details); emitFinalizedEntries(); },
    error: (details) => { builder.onErrorOccurred(details); emitFinalizedEntries(); }
  };

  browser.webRequest.onBeforeRequest.addListener(listeners.beforeRequest, filter, [...requestBodyOpt]);
  browser.webRequest.onSendHeaders.addListener(listeners.sendHeaders, filter, ["requestHeaders"]);
  browser.webRequest.onHeadersReceived.addListener(listeners.headersReceived, filter, ["responseHeaders"]);
  browser.webRequest.onCompleted.addListener(listeners.completed, filter);
  browser.webRequest.onErrorOccurred.addListener(listeners.error, filter);

  recording = { tabId: tab.id, sessionId, ownsSession, bridge, builder, settings, listeners, startedAt: new Date().toISOString() };
  updateBadge();

  if (ownsSession) {
    bridge.send({
      type: "session.start",
      session_id: sessionId,
      payload: { name: `Firefox recording ${new Date().toLocaleString()}`, initiated_by: "firefox-extension" }
    });
  }

  // Tell content script to start capturing DOM events
  try {
    await browser.tabs.sendMessage(tab.id, { type: "recorder.start", settings: { captureFieldValues: settings.captureFieldValues } });
  } catch {
    // Content script not loaded yet; inject manually
    await browser.tabs.executeScript(tab.id, { file: "labels.js", allFrames: true, runAt: "document_start" });
    await browser.tabs.executeScript(tab.id, { file: "content-firefox.js", allFrames: true, runAt: "document_start" });
    await browser.tabs.sendMessage(tab.id, { type: "recorder.start", settings: { captureFieldValues: settings.captureFieldValues } });
  }

  return status();
}

function emitFinalizedEntries() {
  if (!recording) return;
  for (const entry of recording.builder.drainFinalized()) {
    recording.bridge.send({ type: "har.entry", session_id: recording.sessionId, payload: entry });
  }
}

async function stopCapture() {
  if (!recording) return status();
  const { bridge, builder, sessionId, ownsSession, tabId, listeners } = recording;

  // Remove the exact callbacks registered at start (LIST-174).
  browser.webRequest.onBeforeRequest.removeListener(listeners.beforeRequest);
  browser.webRequest.onSendHeaders.removeListener(listeners.sendHeaders);
  browser.webRequest.onHeadersReceived.removeListener(listeners.headersReceived);
  browser.webRequest.onCompleted.removeListener(listeners.completed);
  browser.webRequest.onErrorOccurred.removeListener(listeners.error);

  // Finalize in-flight requests before draining so stop never drops them.
  builder.finalizeOpen("capture-stopped");
  emitFinalizedEntries();

  // Send har.complete with assembled pages
  bridge.send({
    type: "har.complete",
    session_id: sessionId,
    payload: {
      pages: builder.getPages(),
      creator: { name: "Flow extension (Firefox)", version: "1.7.7" }
    }
  });

  if (ownsSession) {
    bridge.send({ type: "session.stop", session_id: sessionId, payload: {} });
  }

  // Tell content script to stop
  try { await browser.tabs.sendMessage(tabId, { type: "recorder.stop" }); } catch {}

  await bridge.drain(2000);
  bridge.close();
  recording = null;
  updateBadge();
  return status();
}

function status() {
  return {
    recording: !!recording,
    sessionId: recording?.sessionId || null,
    tabId: recording?.tabId || null,
    startedAt: recording?.startedAt || null,
    // Firefox webRequest doesn't detach like CDP — no capture gaps
    attached: recording ? true : undefined,
    captureGaps: 0
  };
}

// --- Message handling from popup ---

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handle = async () => {
    try {
      switch (message.type) {
        case "settings.get":
          return { ok: true, result: await getSettings() };
        case "control.access":
          FlowControlAccess.assertOwner(sender, browser.runtime);
          await browser.storage.local.set(FlowControlAccess.createGrant(message.duration));
          return { ok: true, result: await getSettings() };
        case "settings.save":
          FlowControlAccess.assertSettingsPatch(message.settings);
          await browser.storage.local.set(message.settings);
          if ("bridgeToken" in message.settings || "bridgeUrl" in message.settings) await ensureControl();
          return { ok: true, result: await getSettings() };
        case "capture.start":
          return { ok: true, result: await startCapture() };
        case "capture.stop":
          return { ok: true, result: await stopCapture() };
        case "capture.status":
          return { ok: true, result: status() };
        case "sidecar.open":
          return { ok: true, result: await openSidecar() };
        case "agent.run.start": {
          await ensureControl();
          if (!control) throw new Error("Pair the extension with Flow first");
          const runId = crypto.randomUUID();
          const tabId = await originTabForRun(runId);
          if (message.chatRun === true) {
            await browser.storage.local.set({ [CHAT_PENDING_RUN_KEY]: { runId, tabId } });
          }
          control.send({
            type: "agent.run.start",
            payload: {
              protocol_version: 2,
              run_id: runId,
              scope: {
                kind: "extension_browser",
                runtime_id: browser.runtime.id,
                client_id: await getClientId(),
                browser: "firefox",
              },
              provider: message.provider || "kiro",
              prompt: String(message.prompt || ""),
            },
          });
          return { ok: true, result: { runId, tabId, browser: "firefox" } };
        }
        case "agent.run.cancel":
          control?.send({ type: "agent.run.cancel", payload: { run_id: message.runId } });
          return { ok: true, result: { runId: message.runId } };
        case "agent.run.status":
          control?.send({ type: "agent.run.status", payload: { run_id: message.runId } });
          return { ok: true, result: { runId: message.runId } };
        case "agent.confirmation.result":
          control?.send({ type: "agent.confirmation.result", payload: {
            run_id: message.runId,
            confirmation_id: message.confirmationId,
            approved: Boolean(message.approved),
          } });
          return { ok: true, result: { runId: message.runId } };
        case "agent.settings.get":
          control?.send({ type: "agent.settings.get", payload: {} });
          return { ok: true, result: { requested: true } };
        case "agent.settings.set":
          control?.send({ type: "agent.settings.set", payload: message.settings || {} });
          return { ok: true, result: { requested: true } };
        case "agent.secret.write":
        case "agent.secret.clear":
          control?.send({ type: message.type, payload: message.payload || {} });
          return { ok: true, result: { requested: true } };
        case "pair.start":
          return { ok: true, result: await pairWithDesktop() };
        case "dom.event":
          // Relay DOM events from content script to the bridge
          if (recording && recording.bridge.socket?.readyState === WebSocket.OPEN) {
            recording.bridge.send({
              type: "browser.action",
              session_id: recording.sessionId,
              occurred_at: message.occurred_at,
              payload: message.payload
            });
          }
          return { ok: true };
        default:
          return { ok: false, error: `Unknown message type: ${message.type}` };
      }
    } catch (error) {
      return { ok: false, error: error.message };
    }
  };

  // Firefox MV2 supports returning a Promise from onMessage
  handle().then(sendResponse);
  return true; // Indicate async response
});
