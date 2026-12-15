/**
 * LocalBridge  -  WebSocket client for the Flow desktop bridge.
 *
 * Transport layer of the extension half of the pipeline:
 * `content.js / har.js -> background.js -> LocalBridge -> desktop bridge`.
 *
 * Security notes:
 * - Connects only to the configured Flow loopback bridge.
 * - Authenticates with `bridge.hello` + pairing token before any session
 *   traffic; the desktop closes the socket on any other pre-auth message.
 * - `requestPairing()` implements the unauthenticated half of the GUI
 *   pairing flow (LIST-007): it may ONLY send `pair.request` and receives the
 *   token in `pair.approved` after the user approves in the desktop UI.
 */

/** Display name presented in the desktop Approve/Deny prompt. */
export const PAIR_CLIENT_NAME = "Flow Extension";

/**
 * Request pairing with the desktop app.
 *
 * Opens an unauthenticated socket, sends a single `pair.request` carrying the
 * client name, a random nonce (shown in the desktop prompt so the user can
 * verify the requester), and the extension's stable `clientId` (persisted in
 * chrome.storage) which powers the desktop's "Remember this client" feature:
 * remembered ids are auto-approved without a prompt (LIST-018).
 *
 * @param {string} url Flow bridge WebSocket URL.
 * @param {object} [options]
 * @param {string} [options.clientName] Name shown in the desktop pairing prompt.
 * @param {string} [options.clientId] Stable client id for auto-approval.
 * @param {number} [options.timeoutMs] Must exceed the desktop's 60 s pending timeout.
 * @returns {Promise<string>} Resolves with the bridge token on approval.
 *   Rejects on denial, timeout, or connection failure.
 */
export function requestPairing(url, { clientName = PAIR_CLIENT_NAME, clientId = "", timeoutMs = 65000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const nonce = crypto.randomUUID();
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("Pairing timed out waiting for desktop approval"));
    }, timeoutMs);

    const fail = (message) => { clearTimeout(timer); socket.close(); reject(new Error(message)); };

    socket.onopen = () => {
      socket.send(JSON.stringify({
        type: "pair.request",
        occurred_at: new Date().toISOString(),
        payload: { client: clientName, client_id: clientId, nonce, protocol_version: 1 }
      }));
    };

    socket.onmessage = (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === "pair.approved" && message.token) {
        clearTimeout(timer);
        socket.close();
        resolve(message.token);
      } else if (message.type === "pair.denied") {
        fail(message.payload?.reason || "Pairing was denied");
      } else if (message.type === "bridge.error") {
        fail(message.error || "Pairing rejected by the desktop bridge");
      }
    };

    socket.onerror = () => fail("Could not connect to the desktop bridge");
  });
}

/**
 * Authenticated bridge connection used during recording.
 *
 * Buffers outbound messages while disconnected and reconnects automatically
 * unless `close()` was called (intentional shutdown).
 */
export class LocalBridge {
  constructor(url, token, { clientId = "", runtimeId = "", browser = "chrome" } = {}) {
    this.url = url;
    this.token = token;
    this.clientId = clientId;
    this.runtimeId = runtimeId;
    this.browser = browser;
    this.socket = null;
    /** Messages queued while the socket was not OPEN. */
    this.queue = [];
    /** Pending `waitForReady()` promises, resolved by `bridge.ready`. */
    this.readyWaiters = [];
    this.closedIntentionally = false;
    this.reconnectTimer = null;
    /**
     * LIST-079a: set when the desktop rejected our `bridge.hello` token
     * (`bridge.error: authentication failed`). The token rotates on every
     * desktop app start, so a stored token from BEFORE a restart is
     * permanently dead — reconnecting with it forever is pure log spam.
     * Auth failure therefore STOPS the reconnect loop; the consumer
     * (background.js) installs `onAuthFailure` to clear the stale token and
     * re-pair once.
     */
    this.authFailed = false;
    /** @type {null | (() => void)} */
    this.onAuthFailure = null;
    /**
     * LIST-097: optional hook fired on every scheduled reconnect attempt so
     * background.js can count them in its diagnostics object.
     * @type {null | (() => void)}
     */
    this.onReconnectAttempt = null;
    /**
     * Optional hook for server-PUSHED messages that are neither
     * `bridge.ready` nor errors — the desktop's LIST-079 session lifecycle
     * broadcasts (`session.started` / `session.stopped`). background.js
     * installs it on its control connection.
     * @type {null | ((message: object) => void)}
     */
    this.onEvent = null;
  }

  /** Connect (no-op when already open) and send `bridge.hello` on open. */
  async connect(timeoutMs = 5000) {
    this.closedIntentionally = false;
    if (this.socket?.readyState === WebSocket.OPEN) return;

    await new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url);
      this.socket = socket;
      const timeout = setTimeout(() => {
        socket.close();
        reject(new Error(`Bridge connection timed out: ${this.url}`));
      }, timeoutMs);

      socket.onopen = () => {
        clearTimeout(timeout);
        this.sendNow({
          type: "bridge.hello",
          occurred_at: new Date().toISOString(),
          token: this.token,
          payload: {
            client: this.browser === "firefox" ? "firefox-extension" : "chrome-extension",
            client_id: this.clientId,
            runtime_id: this.runtimeId,
            browser: this.browser,
            protocol_version: 2
          }
        });
        this.flush();
        resolve();
      };

      socket.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data);
          if (message.type === "bridge.ready") {
            // Authentication accepted; release anyone waiting for readiness.
            const waiters = this.readyWaiters.splice(0);
            for (const waiter of waiters) waiter.resolve(message);
          } else if (message.type === "bridge.error" && /authentication failed/i.test(String(message.error || ""))) {
            // LIST-079a: stale token (the desktop rotated it at restart).
            // Fail every readiness waiter, suppress reconnect, and let the
            // consumer re-pair — do NOT loop on a permanently dead token.
            this.authFailed = true;
            const waiters = this.readyWaiters.splice(0);
            for (const waiter of waiters) waiter.reject(new Error("Bridge token rejected; re-pairing required"));
            try { this.onAuthFailure?.(); } catch { /* consumer hook must not break us */ }
            socket.close();
          } else if (message.type !== "bridge.error") {
            // Server-pushed traffic (LIST-079 session lifecycle broadcasts).
            try { this.onEvent?.(message); } catch { /* consumer hook must not break us */ }
          }
        } catch (error) {
          console.warn("Invalid bridge response", error);
        }
      };

      socket.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("Could not connect to the desktop bridge"));
      };

      socket.onclose = () => {
        this.socket = null;
        if (!this.closedIntentionally && !this.authFailed) this.scheduleReconnect();
      };
    });
  }

  /** Resolve with the `bridge.ready` message once the desktop authenticates us. */
  waitForReady(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Desktop bridge did not authenticate")), timeoutMs);
      this.readyWaiters.push({
        resolve: (message) => {
          clearTimeout(timeout);
          resolve(message);
        },
        reject
      });
    });
  }

  /** Send a message, queueing it when the socket is not currently open. */
  send(message) {
    const envelope = {
      occurred_at: new Date().toISOString(),
      payload: {},
      ...message
    };
    if (this.socket?.readyState === WebSocket.OPEN) this.sendNow(envelope);
    else this.queue.push(envelope);
  }

  /** Return one correlated terminal tool result to the desktop hub. */
  sendAgentResult(result) {
    this.send({ type: "agent.tool.result", payload: result });
  }

  /** Serialize and transmit immediately (assumes an OPEN socket). */
  sendNow(message) {
    this.socket?.send(JSON.stringify(message));
  }

  /** Drain queued messages after (re)connect. */
  flush() {
    while (this.queue.length && this.socket?.readyState === WebSocket.OPEN) {
      this.sendNow(this.queue.shift());
    }
  }

  /** Reconnect after an unintentional drop (1.5 s fixed backoff). */
  scheduleReconnect() {
    // LIST-097: count the attempt before the timer so even a never-firing
    // reconnect (worker frozen) was at least recorded.
    try { this.onReconnectAttempt?.(); } catch { /* consumer hook must not break us */ }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect().catch(() => {}), 1500);
  }

  /** Wait (bounded) until the outbound queue has been transmitted — i.e.
   *  the socket is OPEN and the queue is empty. Used before an intentional
   *  close (LIST-075 flush-before-close): closing with a non-empty queue
   *  silently discarded final har.entry / har.complete messages whenever
   *  the socket happened to be mid-reconnect at stop time. Resolves on the
   *  deadline too; callers treat it as best-effort, never as an error. */
  drain(timeoutMs = 5000) {
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const check = () => {
        if (this.closedIntentionally) return resolve();
        if (!this.queue.length && this.socket?.readyState === WebSocket.OPEN) return resolve();
        if (Date.now() >= deadline) return resolve();
        setTimeout(check, 100);
      };
      check();
    });
  }

  /** Shut down permanently; suppresses the reconnect loop. */
  close() {
    this.closedIntentionally = true;
    clearTimeout(this.reconnectTimer);
    this.socket?.close();
    this.socket = null;
  }
}
