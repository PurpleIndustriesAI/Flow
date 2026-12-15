/**
 * HarBuilder for Firefox — converts webRequest events into HAR 1.2 entries.
 *
 * ARCHITECTURE NOTE: Firefox does NOT have `chrome.debugger` / CDP access from
 * extensions. Instead, we use `browser.webRequest` (with blocking permission)
 * to observe network traffic. This produces slightly less granular timing data
 * than CDP (no per-phase DNS/connect/SSL breakdown from webRequest alone), but
 * captures the same request/response headers, status codes, URLs, and bodies.
 *
 * For detailed timing: Firefox exposes `performance.getEntriesByType("resource")`
 * in the content script, which we can correlate with webRequest events.
 *
 * Security: All redaction happens BEFORE data is sent to the desktop bridge,
 * using the same redaction rules as the Chrome extension (shared redaction.js).
 */

// Redaction functions — same as Chrome extension (imported or inlined).
// Firefox MV2 background scripts can't use ES module imports, so we inline
// the critical redaction logic here and share via globalThis.

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization", "cookie", "set-cookie", "proxy-authorization",
  "proxy-authenticate", "x-api-key", "x-csrf-token", "x-xsrf-token"
]);

const SENSITIVE_KEY_PATTERN = /token|password|passwd|secret|api[_-]?key|session[_-]?id|csrf|auth/i;

function redactHeaderValue(name) {
  return SENSITIVE_HEADER_NAMES.has(name.toLowerCase());
}

function redactQueryParam(name) {
  return SENSITIVE_KEY_PATTERN.test(name);
}

function redactUrl(url) {
  try {
    const parsed = new URL(url);
    for (const [key] of parsed.searchParams) {
      if (redactQueryParam(key)) parsed.searchParams.set(key, "[REDACTED]");
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

function redactHeaders(headers) {
  return (headers || []).map(({ name, value }) => ({
    name,
    value: redactHeaderValue(name) ? "[REDACTED]" : value
  }));
}

function redactStructured(value) {
  if (Array.isArray(value)) return value.map(redactStructured);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      SENSITIVE_KEY_PATTERN.test(key) ? "[REDACTED]" : redactStructured(item)
    ]));
  }
  return value;
}

function redactRequestText(text) {
  try { return JSON.stringify(redactStructured(JSON.parse(text))); }
  catch {}
  if (text.includes("=")) {
    try {
      const params = new URLSearchParams(text);
      for (const [key] of params) if (redactQueryParam(key)) params.set(key, "[REDACTED]");
      return params.toString();
    } catch {}
  }
  return "[UNSTRUCTURED REQUEST BODY OMITTED IN SAFE MODE]";
}

function queryStringFromUrl(url) {
  try {
    const parsed = new URL(url);
    return [...parsed.searchParams].map(([name, value]) => ({
      name,
      value: redactQueryParam(name) ? "[REDACTED]" : value
    }));
  } catch {
    return [];
  }
}

/**
 * Firefox HAR builder using webRequest events.
 *
 * Lifecycle per request:
 *   onBeforeRequest → onSendHeaders → onHeadersReceived → onCompleted/onErrorOccurred
 *
 * Unlike CDP, webRequest doesn't give us response bodies by default.
 * Firefox does support `browser.webRequest.filterResponseData()` for body
 * capture, but we keep it OFF by default (same privacy stance as Chrome).
 */
class FirefoxHarBuilder {
  constructor(options = {}) {
    this.options = {
      captureRequestBodies: false,
      captureResponseBodies: false,
      unsafe: false,
      ...options
    };
    this.active = new Map();
    this.finalized = [];
    this.startTime = Date.now();
  }

  /** Process onBeforeRequest — creates the initial record. */
  onBeforeRequest(details) {
    if (details.tabId < 0) return; // Background request, skip
    const record = {
      requestId: details.requestId,
      startTime: details.timeStamp,
      entry: {
        startedDateTime: new Date(details.timeStamp).toISOString(),
        time: 0,
        request: {
          method: details.method,
          url: this.options.unsafe ? details.url : redactUrl(details.url),
          httpVersion: "HTTP/1.1",
          headers: [],
          queryString: this.options.unsafe
            ? [...new URL(details.url).searchParams].map(([name, value]) => ({ name, value }))
            : queryStringFromUrl(details.url),
          cookies: [],
          headersSize: -1,
          bodySize: details.requestBody?.raw?.[0]?.bytes?.byteLength || 0
        },
        response: {
          status: 0,
          statusText: "",
          httpVersion: "HTTP/1.1",
          headers: [],
          cookies: [],
          content: { size: 0, mimeType: "application/octet-stream" },
          redirectURL: "",
          headersSize: -1,
          bodySize: -1
        },
        cache: {},
        timings: {
          blocked: 0,
          dns: -1,
          connect: -1,
          ssl: -1,
          send: 0,
          wait: 0,
          receive: 0
        }
      }
    };

    // Capture request body if opted in
    if (this.options.captureRequestBodies && details.requestBody) {
      const raw = details.requestBody.raw;
      if (raw && raw.length > 0) {
        const decoder = new TextDecoder();
        const text = raw.map(part => decoder.decode(part.bytes)).join("");
        record.entry.request.postData = {
          mimeType: "application/octet-stream",
          text: this.options.unsafe ? text.slice(0, 65536) : redactRequestText(text).slice(0, 65536)
        };
      } else if (details.requestBody.formData) {
        record.entry.request.postData = {
          mimeType: "application/x-www-form-urlencoded",
          text: Object.entries(details.requestBody.formData)
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(this.options.unsafe || !redactQueryParam(k) ? v.join(",") : "[REDACTED]")}`)
            .join("&")
        };
      }
    }

    this.active.set(details.requestId, record);
  }

  /** Process onSendHeaders — captures the actual request headers sent. */
  onSendHeaders(details) {
    const record = this.active.get(details.requestId);
    if (!record) return;
    record.entry.request.headers = this.options.unsafe
      ? (details.requestHeaders || []).map(({ name, value }) => ({ name, value: value || "" }))
      : redactHeaders((details.requestHeaders || []).map(({ name, value }) => ({ name, value: value || "" })));
    record.entry.request.httpVersion = "HTTP/1.1"; // webRequest doesn't expose version
    record.sendTime = details.timeStamp;
  }

  /** Process onHeadersReceived — captures response status and headers. */
  onHeadersReceived(details) {
    const record = this.active.get(details.requestId);
    if (!record) return;
    record.entry.response.status = details.statusCode;
    record.entry.response.statusText = details.statusLine?.split(" ").slice(2).join(" ") || "";
    record.entry.response.httpVersion = details.statusLine?.split(" ")[0] || "HTTP/1.1";
    record.entry.response.headers = this.options.unsafe
      ? (details.responseHeaders || []).map(({ name, value }) => ({ name, value: value || "" }))
      : redactHeaders((details.responseHeaders || []).map(({ name, value }) => ({ name, value: value || "" })));
    record.responseTime = details.timeStamp;

    // Extract content type
    const ct = (details.responseHeaders || []).find(h => h.name.toLowerCase() === "content-type");
    if (ct) record.entry.response.content.mimeType = ct.value.split(";")[0].trim();

    // Extract content length
    const cl = (details.responseHeaders || []).find(h => h.name.toLowerCase() === "content-length");
    if (cl) {
      record.entry.response.content.size = parseInt(cl.value, 10) || 0;
      record.entry.response.bodySize = parseInt(cl.value, 10) || 0;
    }
  }

  /** Process onCompleted — finalizes the entry with timing. */
  onCompleted(details) {
    const record = this.active.get(details.requestId);
    if (!record) return;
    this.active.delete(details.requestId);

    const totalMs = details.timeStamp - record.startTime;
    record.entry.time = totalMs;

    // Best-effort timing breakdown from the timestamps we have
    const sendDuration = (record.sendTime || record.startTime) - record.startTime;
    const waitDuration = (record.responseTime || details.timeStamp) - (record.sendTime || record.startTime);
    const receiveDuration = details.timeStamp - (record.responseTime || details.timeStamp);

    record.entry.timings = {
      blocked: 0,
      dns: -1,
      connect: -1,
      ssl: -1,
      send: Math.max(0, sendDuration),
      wait: Math.max(0, waitDuration),
      receive: Math.max(0, receiveDuration)
    };

    // Redirect URL
    if (details.redirectUrl) {
      record.entry.response.redirectURL = this.options.unsafe
        ? details.redirectUrl
        : redactUrl(details.redirectUrl);
    }

    this.finalized.push(record.entry);
  }

  /** Process onErrorOccurred — record as a failed request. */
  onErrorOccurred(details) {
    const record = this.active.get(details.requestId);
    if (!record) return;
    this.active.delete(details.requestId);

    record.entry.time = details.timeStamp - record.startTime;
    record.entry.response.status = 0;
    record.entry.response.statusText = details.error || "net::ERR_FAILED";
    record.entry.response._error = details.error;

    this.finalized.push(record.entry);
  }

  /** Finalize requests still open when capture stops, so stop is lossless. */
  finalizeOpen(reason = "capture-stopped") {
    const stoppedAt = Date.now();
    for (const [requestId, record] of this.active.entries()) {
      record.entry.time = Math.max(0, stoppedAt - record.startTime);
      record.entry.response.statusText = "Incomplete";
      record.entry.comment = `Request incomplete: ${reason}`;
      this.finalized.push(record.entry);
      this.active.delete(requestId);
    }
  }

  /** Drain finalized entries (same interface as Chrome's HarBuilder). */
  drainFinalized() {
    const entries = this.finalized.splice(0);
    return entries;
  }

  /** Get HAR pages array. */
  getPages() {
    return [{
      startedDateTime: new Date(this.startTime).toISOString(),
      id: "page_1",
      title: "Recorded page",
      pageTimings: {}
    }];
  }
}

// Expose globally for the background script
globalThis.FirefoxHarBuilder = FirefoxHarBuilder;
globalThis.ListeriaRedaction = { redactUrl, redactHeaders, queryStringFromUrl };
