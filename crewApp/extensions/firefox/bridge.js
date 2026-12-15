/**
 * Bridge pairing helper for Firefox (MV2 compatible, no ES module import).
 *
 * Exposes requestPairing via globalThis so background-firefox.js can call it.
 * Same protocol as Chrome: pair.request → desktop Approve/Deny → pair.approved.
 */

globalThis.ListeriaRequestPairing = function requestPairing(url, { clientName = "Flow Firefox Extension", clientId = "", timeoutMs = 65000 } = {}) {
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
};

globalThis.ListeriaLocalBridge = class LocalBridge {
  constructor(url, token, { clientId = "", runtimeId = "", browser = "firefox" } = {}) {
    this.url = url;
    this.token = token;
    this.clientId = clientId;
    this.runtimeId = runtimeId;
    this.browser = browser;
    this.socket = null;
    this.queue = [];
    this.readyWaiters = [];
    this.closedIntentionally = false;
    this.authFailed = false;
    this.reconnectTimer = null;
    this.onAuthFailure = null;
    this.onReconnectAttempt = null;
    this.onEvent = null;
  }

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
            for (const waiter of this.readyWaiters.splice(0)) waiter.resolve(message);
          } else if (message.type === "bridge.error" && /authentication failed/i.test(String(message.error || ""))) {
            this.authFailed = true;
            for (const waiter of this.readyWaiters.splice(0)) waiter.reject(new Error("Bridge token rejected; re-pairing required"));
            try { this.onAuthFailure?.(); } catch { /* isolate consumer callbacks */ }
            socket.close();
          } else if (message.type !== "bridge.error") {
            try { this.onEvent?.(message); } catch { /* isolate consumer callbacks */ }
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

  waitForReady(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Desktop bridge did not authenticate")), timeoutMs);
      this.readyWaiters.push({
        resolve: (message) => { clearTimeout(timeout); resolve(message); },
        reject
      });
    });
  }

  send(message) {
    const envelope = { occurred_at: new Date().toISOString(), payload: {}, ...message };
    if (this.socket?.readyState === WebSocket.OPEN) this.sendNow(envelope);
    else this.queue.push(envelope);
  }

  sendAgentResult(result) {
    this.send({ type: "agent.tool.result", payload: result });
  }

  sendNow(message) { this.socket?.send(JSON.stringify(message)); }

  flush() {
    while (this.queue.length && this.socket?.readyState === WebSocket.OPEN) this.sendNow(this.queue.shift());
  }

  scheduleReconnect() {
    try { this.onReconnectAttempt?.(); } catch { /* isolate consumer callbacks */ }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect().catch(() => {}), 1500);
  }

  close() {
    this.closedIntentionally = true;
    clearTimeout(this.reconnectTimer);
    this.socket?.close();
    this.socket = null;
  }
};
