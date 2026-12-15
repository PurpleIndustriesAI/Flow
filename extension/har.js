/**
 * HarBuilder — converts Chrome DevTools Protocol Network events into
 * redacted HAR 1.2 entries.
 *
 * ARCHITECTURE NOTE (LIST-072): This module is a PURE ES module with ZERO
 * dependency on Chrome extension APIs. It processes raw CDP Network/Page
 * events into HAR 1.2 entries and can run in ANY JavaScript environment:
 *   - In the Chrome extension service worker (production path)
 *   - In Node.js (proven by scripts/smoke/smoke-har-chrome.mjs)
 *   - Potentially compiled to WASM for the Rust desktop app
 * This is the key enabler for extensionless capture mode.
 *
 * Usage: background.js feeds CDP events into this builder;
 * completed entries are drained and streamed to the desktop bridge as
 * `har.entry` messages, and the desktop assembles `network.har` on
 * `har.complete`.
 *
 * SECURITY: every URL, header set, and optional request body passes through
 * redaction.js BEFORE leaving the extension, so the desktop only ever
 * receives redacted data.
 */
import { queryStringFromUrl, rawQueryStringFromUrl, headersToArray, redactHeaders, redactPostData, redactUrl, recursivelyRedact } from "./redaction.js";

/** Case-insensitive header lookup; returns "" when absent. */
function headerValue(headers, wanted) {
  const match = headers.find(({ name }) => name.toLowerCase() === wanted.toLowerCase());
  return match?.value || "";
}

/** Millisecond duration between two CDP timestamps; -1 when either is
 *  missing/invalid (HAR uses -1 for "not applicable"). */
function safeDuration(end, start) {
  if (typeof end !== "number" || typeof start !== "number" || end < 0 || start < 0) return -1;
  return Math.max(0, end - start);
}

/** Build the HAR `timings` object from a CDP `timing` structure plus the
 *  body-receive duration measured between responseReceived and loadingFinished. */
function timingFromResponse(response, receiveMs = 0) {
  const timing = response?.timing;
  if (!timing) {
    return {
      blocked: 0,
      dns: -1,
      connect: -1,
      ssl: -1,
      send: 0,
      wait: 0,
      receive: Math.max(0, receiveMs)
    };
  }

  const dns = safeDuration(timing.dnsEnd, timing.dnsStart);
  const connect = safeDuration(timing.connectEnd, timing.connectStart);
  const ssl = safeDuration(timing.sslEnd, timing.sslStart);
  const send = safeDuration(timing.sendEnd, timing.sendStart);
  const wait = safeDuration(timing.receiveHeadersEnd, timing.sendEnd);
  const firstPhase = [timing.dnsStart, timing.connectStart, timing.sendStart]
    .filter((value) => typeof value === "number" && value >= 0)
    .sort((a, b) => a - b)[0] ?? 0;

  return {
    blocked: Math.max(0, firstPhase),
    dns,
    connect,
    ssl,
    send: send < 0 ? 0 : send,
    wait: wait < 0 ? 0 : wait,
    receive: Math.max(0, receiveMs)
  };
}

/** Sum of positive timing phases; HAR entry `time` (ms). */
function totalTime(timings) {
  return Object.values(timings).reduce((sum, value) => sum + (value > 0 ? value : 0), 0);
}

/** Map CDP protocol tokens (h2/h3/…) to HAR httpVersion strings. */
function httpVersion(protocol) {
  if (!protocol) return "HTTP/1.1";
  if (protocol === "h2") return "HTTP/2";
  if (protocol === "h3") return "HTTP/3";
  return protocol.toUpperCase();
}

/**
 * Stateful CDP-to-HAR converter.
 *
 * Lifecycle per request: requestWillBeSent (creates the record) ->
 * ExtraInfo/dataReceived/responseReceived (enrich) -> loadingFinished or
 * loadingFailed (finalize). Redirect chains finalize the previous record and
 * open a new one with an incremented redirect index. Records stay in
 * `active` until finalized; `drainFinalized()` hands finished entries to the
 * bridge streamer exactly once.
 *
 * @param {object} [options]
 * @param {boolean} [options.captureRequestBodies=false] Attach redacted
 *   request bodies (off by default; bodies can contain credentials).
 * @param {number} [options.maxRequestBodyBytes=65536] Truncation limit.
 * @param {boolean} [options.captureResponseBodiesRedacted=false] F12-grade
 *   capture (LIST-079): attach REDACTED response bodies — JSON bodies pass
 *   through recursivelyRedact, other text types are stored capped, binary
 *   bodies are omitted with a size note. Independent of `unsafe`.
 * @param {number} [options.maxResponseBodyBytes=1048576] Response-body cap.
 * @param {boolean} [options.unsafe=false] FULL-CAPTURE mode: skip ALL
 *   header/query/URL redaction and store raw request bodies. Only enabled by
 *   an explicit user action; the resulting HAR contains live credentials.
 */
export class HarBuilder {
  constructor(options = {}) {
    this.options = {
      captureRequestBodies: false,
      maxRequestBodyBytes: 65536,
      captureResponseBodiesRedacted: false,
      maxResponseBodyBytes: 1048576,
      unsafe: false,
      ...options
    };
    this.active = new Map();
    this.redirectCounts = new Map();
    this.finalized = [];
    this.pages = new Map();
  }

  /** Create (or reuse) the HAR page for a CDP loaderId. */
  ensurePage(loaderId = "page") {
    const id = loaderId || "page";
    if (!this.pages.has(id)) {
      this.pages.set(id, {
        startedDateTime: new Date().toISOString(),
        id,
        title: "Recorded page",
        pageTimings: {}
      });
    }
    return id;
  }

  /** Header set for the HAR: redacted in safe mode, raw in unsafe mode. */
  headers(rawHeaders) {
    return this.options.unsafe ? headersToArray(rawHeaders) : redactHeaders(rawHeaders);
  }

  /** URL for the HAR: sensitive params redacted in safe mode, raw in unsafe mode. */
  url(rawUrl) {
    const url = String(rawUrl || "");
    return this.options.unsafe ? url : redactUrl(url);
  }

  /** Track top-frame navigations as HAR pages (subframes are ignored). */
  frameNavigated(params) {
    const frame = params?.frame;
    if (!frame || frame.parentId) return;
    const id = this.ensurePage(frame.loaderId || frame.id);
    const page = this.pages.get(id);
    page.title = frame.name || frame.url || "Recorded page";
    page._url = this.url(frame.url);
  }

  loadEventFired(params) {
    for (const page of this.pages.values()) {
      if (!page.pageTimings.onLoad && params?.timestamp) {
        page.pageTimings.onLoad = -1;
      }
    }
  }

  /** CDP Network.requestWillBeSent: start a record; on redirects, finalize
   *  the previous hop first so the chain appears as separate HAR entries. */
  requestWillBeSent(params) {
    const requestId = params.requestId;
    if (!requestId) return;

    if (params.redirectResponse && this.active.has(requestId)) {
      const previous = this.active.get(requestId);
      this.applyResponseObject(previous, params.redirectResponse, params.timestamp);
      previous.entry.response.redirectURL = this.url(params.request?.url);
      this.finalizeRecord(previous, params.timestamp, null, "redirect");
      this.active.delete(requestId);
      this.redirectCounts.set(requestId, (this.redirectCounts.get(requestId) || 0) + 1);
    }

    const pageRef = this.ensurePage(params.loaderId || "page");
    const request = params.request || {};
    const requestHeaders = this.headers(request.headers || {});
    const mimeType = headerValue(requestHeaders, "content-type");
    const record = {
      requestId,
      redirectIndex: this.redirectCounts.get(requestId) || 0,
      startTimestamp: params.timestamp,
      responseTimestamp: null,
      encodedDataLength: 0,
      decodedDataLength: 0,
      entry: {
        pageref: pageRef,
        startedDateTime: params.wallTime
          ? new Date(params.wallTime * 1000).toISOString()
          : new Date().toISOString(),
        time: 0,
        request: {
          method: request.method || "GET",
          url: this.url(request.url),
          httpVersion: "HTTP/1.1",
          headers: requestHeaders,
          queryString: this.options.unsafe
            ? rawQueryStringFromUrl(request.url || "")
            : queryStringFromUrl(request.url || ""),
          cookies: [],
          headersSize: -1,
          bodySize: Number(request.postData?.length || 0)
        },
        response: {
          status: 0,
          statusText: "Pending",
          httpVersion: "HTTP/1.1",
          headers: [],
          cookies: [],
          content: {
            size: 0,
            mimeType: "application/octet-stream"
          },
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
        },
        serverIPAddress: "",
        connection: ""
      }
    };

    // LIST-079 F12-grade: keep the CDP initiator (script stack / parser /
    // redirect cause) as a HAR custom field — DevTools shows it as the
    // "Initiator" column and it is invaluable for "what triggered this call".
    if (params.initiator) record.entry._initiator = params.initiator;

    if (this.options.captureRequestBodies && request.postData) {
      record.entry.request.postData = {
        mimeType: mimeType || "application/octet-stream",
        // Unsafe mode stores the raw body verbatim (truncated only).
        text: this.options.unsafe
          ? String(request.postData).slice(0, this.options.maxRequestBodyBytes)
          : redactPostData(request.postData, mimeType, this.options.maxRequestBodyBytes)
      };
    }

    this.active.set(requestId, record);
  }

  /** CDP Network.requestWillBeSentExtraInfo: replace headers with the
   *  authoritative (redacted) set including cookies. */
  requestExtraInfo(params) {
    const record = this.active.get(params.requestId);
    if (!record) return;
    record.entry.request.headers = this.headers(params.headers || {});
  }

  /** CDP Network.responseReceived: stamp status/headers/timing. */
  responseReceived(params) {
    const record = this.active.get(params.requestId);
    if (!record) return;
    record.responseTimestamp = params.timestamp;
    this.applyResponseObject(record, params.response, params.timestamp);
  }

  /** CDP Network.responseReceivedExtraInfo: authoritative response headers
   *  (redacted) and status code. */
  responseExtraInfo(params) {
    const record = this.active.get(params.requestId);
    if (!record) return;
    record.entry.response.headers = this.headers(params.headers || {});
    if (typeof params.statusCode === "number") record.entry.response.status = params.statusCode;
  }

  /** CDP Network.dataReceived: accumulate decoded/encoded byte counts. */
  dataReceived(params) {
    const record = this.active.get(params.requestId);
    if (!record) return;
    record.decodedDataLength += Number(params.dataLength || 0);
    record.encodedDataLength += Number(params.encodedDataLength || 0);
  }

  /** Merge a CDP response object (status, headers, sizes, remote address)
   *  into an in-flight record. */
  applyResponseObject(record, response = {}, timestamp) {
    const headers = this.headers(response.headers || {});
    const contentLength = Number(headerValue(headers, "content-length") || 0);
    record.responseTimestamp = record.responseTimestamp || timestamp || record.startTimestamp;
    record.entry.response = {
      status: Number(response.status || 0),
      statusText: response.statusText || "",
      httpVersion: httpVersion(response.protocol),
      headers,
      cookies: [],
      content: {
        size: contentLength,
        mimeType: response.mimeType || headerValue(headers, "content-type") || "application/octet-stream"
      },
      redirectURL: this.url(headerValue(headers, "location")),
      headersSize: -1,
      bodySize: Number(response.encodedDataLength || -1)
    };
    record.entry.serverIPAddress = response.remoteIPAddress || "";
    record.entry.connection = String(response.connectionId || "");
  }

  /** CDP Network.loadingFinished: finalize the entry, optionally attaching
   *  a response body. Unsafe mode stores it raw; F12-grade mode (LIST-079)
   *  stores a REDACTED/capped form; otherwise the body is dropped. */
  finish(requestId, params = {}, body = null) {
    const record = this.active.get(requestId);
    if (!record) return null;
    if (body) {
      if (this.options.unsafe) {
        record.entry.response.content.text = body.body;
        if (body.base64Encoded) record.entry.response.content.encoding = "base64";
      } else if (this.options.captureResponseBodiesRedacted) {
        this.attachRedactedBody(record, body);
      }
    }
    this.finalizeRecord(record, params.timestamp, params.encodedDataLength, "finished");
    this.active.delete(requestId);
    return record.entry;
  }

  /** F12-grade safe body (LIST-079): JSON bodies are deep-redacted key by
   *  key; other text types are stored capped; base64/binary bodies are
   *  omitted with a size note — never stored raw in safe mode. */
  attachRedactedBody(record, body) {
    const content = record.entry.response.content;
    const limit = this.options.maxResponseBodyBytes;
    const mime = String(content.mimeType || "").toLowerCase();
    const estimatedBytes = body.base64Encoded
      ? Math.floor((String(body.body).length * 3) / 4)
      : new TextEncoder().encode(String(body.body)).length;
    if (estimatedBytes > limit) {
      content.text = `[RESPONSE BODY OMITTED: ${estimatedBytes} BYTES EXCEEDS LIMIT]`;
      return;
    }
    if (body.base64Encoded) {
      content.text = `[BINARY BODY OMITTED: ${estimatedBytes} BYTES, base64 not stored in safe mode]`;
      return;
    }
    const text = String(body.body);
    if (mime.includes("json")) {
      try {
        content.text = JSON.stringify(recursivelyRedact(JSON.parse(text)));
        return;
      } catch {
        content.text = "[UNPARSEABLE JSON BODY OMITTED]";
        return;
      }
    }
    if (/text\/|xml|javascript|ecmascript|x-www-form-urlencoded|html|css|csv/.test(mime)) {
      content.text = text.slice(0, limit);
      return;
    }
    // Unknown/binary-safe default: size note only.
    content.text = `[BODY OMITTED: ${estimatedBytes} BYTES, unsupported type ${mime || "unknown"}]`;
  }

  /** CDP Network.loadingFailed: finalize as a failed entry with the CDP
   *  error text preserved in `comment`. */
  fail(requestId, params = {}) {
    const record = this.active.get(requestId);
    if (!record) return null;
    record.entry.response.statusText = params.errorText || "Network request failed";
    record.entry.comment = `loadingFailed: ${params.errorText || "unknown error"}`;
    this.finalizeRecord(record, params.timestamp, null, "failed");
    this.active.delete(requestId);
    return record.entry;
  }

  /** Compute timings/sizes, tag the entry with Flow provenance metadata
   *  (HAR custom `_listeria` field), and move it to the finalized queue. */
  finalizeRecord(record, endTimestamp, encodedDataLength, reason) {
    const end = typeof endTimestamp === "number" ? endTimestamp : record.responseTimestamp || record.startTimestamp;
    const receiveMs = record.responseTimestamp
      ? Math.max(0, (end - record.responseTimestamp) * 1000)
      : 0;
    record.entry.timings = timingFromResponse({ timing: record._timing || undefined }, receiveMs);

    // response timing is carried on the original response object; recover it if attached.
    const responseTiming = record.lastResponseTiming;
    if (responseTiming) {
      record.entry.timings = timingFromResponse({ timing: responseTiming }, receiveMs);
    }

    record.entry.time = totalTime(record.entry.timings);
    record.entry.response.content.size = record.decodedDataLength || record.entry.response.content.size || 0;
    record.entry.response.bodySize = Number(encodedDataLength ?? record.encodedDataLength ?? -1);
    record.entry._listeria = {
      requestId: record.requestId,
      redirectIndex: record.redirectIndex,
      completionReason: reason
    };
    this.finalized.push(record.entry);
  }

  /** Stash CDP `timing` from a response/redirect event for later use by
   *  finalizeRecord (the response object is not retained in full). */
  setResponseTiming(requestId, timing) {
    const record = this.active.get(requestId);
    if (record) record.lastResponseTiming = timing;
  }

  /** Finalize every still-open record when capture stops mid-flight so no
   *  completed-but-unflushed request is silently lost. */
  finalizeOpen(reason = "capture-stopped") {
    for (const [requestId, record] of this.active.entries()) {
      record.entry.comment = `Request incomplete: ${reason}`;
      this.finalizeRecord(record, record.responseTimestamp || record.startTimestamp, null, "incomplete");
      this.active.delete(requestId);
    }
  }

  /** Hand finalized entries to the caller exactly once (queue is emptied). */
  drainFinalized() {
    const entries = this.finalized;
    this.finalized = [];
    return entries;
  }

  /** HAR pages array; internal helper fields (prefixed `_`) are stripped. */
  getPages() {
    return [...this.pages.values()].map(({ _url, ...page }) => page);
  }
}
