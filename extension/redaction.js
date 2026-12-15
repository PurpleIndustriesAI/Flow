/**
 * ARCHITECTURE NOTE (LIST-072): This module is a PURE ES module with ZERO
 * Chrome extension API dependencies. It performs credential/PII redaction on
 * HTTP headers, URLs, query strings, and request bodies. Safe to import and
 * use from Node.js, Rust/WASM, or any other JS runtime for extensionless
 * capture mode. See docs/EXTENSION-NECESSITY-ANALYSIS.md.
 */
/**
 * Redaction rules for HAR capture (security-critical).
 *
 * Everything the extension captures passes through these functions BEFORE it
 * leaves the service worker, so the desktop app  -  and any session export  - 
 * only ever sees redacted data. Two mechanisms:
 *
 * 1. SENSITIVE_HEADER_NAMES: exact blocklist (case-insensitive) for headers
 *    whose values are always credentials (Authorization, Cookie, …).
 * 2. SENSITIVE_KEY_PATTERN: substring match for parameter/field names that
 *    commonly carry secrets (token, password, api_key, session, …). Applied
 *    to URL query params, form bodies, and JSON body keys.
 */

/** Replacement marker written in place of any redacted value. */
const REDACTED = "[REDACTED]";

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token"
]);

const SENSITIVE_KEY_PATTERN = /(token|secret|password|passwd|pwd|authorization|auth|session|api[-_]?key|access[-_]?key|refresh[-_]?token|code)/i;

/** True when a header/param/field name is credential-bearing by blocklist
 *  or pattern. Exported for tests. */
export function isSensitiveName(name) {
  return SENSITIVE_HEADER_NAMES.has(String(name).toLowerCase()) || SENSITIVE_KEY_PATTERN.test(String(name));
}

/** Normalize CDP header objects ({name:value} map or array) into the HAR
 *  [{name, value}] array shape. */
export function headersToArray(headers = {}) {
  if (Array.isArray(headers)) {
    return headers.map(({ name, value }) => ({ name: String(name), value: String(value ?? "") }));
  }

  return Object.entries(headers).map(([name, value]) => ({
    name,
    value: Array.isArray(value) ? value.join("\n") : String(value ?? "")
  }));
}

/** Headers array with sensitive values replaced by [REDACTED]. Names are
 *  preserved so the HAR remains diagnostically useful. */
export function redactHeaders(headers = {}) {
  return headersToArray(headers).map(({ name, value }) => ({
    name,
    value: isSensitiveName(name) ? REDACTED : value
  }));
}

/** URL with sensitive query-parameter values redacted. Unparseable URLs are
 *  returned unchanged (never throw on capture path). */
export function redactUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    for (const [name] of url.searchParams.entries()) {
      if (isSensitiveName(name)) {
        url.searchParams.set(name, REDACTED);
      }
    }
    return url.toString();
  } catch {
    return String(rawUrl);
  }
}

/** HAR `queryString` array for a URL with sensitive values redacted. */
export function queryStringFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return [...url.searchParams.entries()].map(([name, value]) => ({
      name,
      value: isSensitiveName(name) ? REDACTED : value
    }));
  } catch {
    return [];
  }
}

/** HAR `queryString` array with NO redaction  -  unsafe full-capture mode only. */
export function rawQueryStringFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return [...url.searchParams.entries()].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

/** Deep-redact object/array values whose KEY matches the sensitive pattern. */
export function recursivelyRedact(value) {
  if (Array.isArray(value)) {
    return value.map(recursivelyRedact);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [
      key,
      isSensitiveName(key) ? REDACTED : recursivelyRedact(child)
    ]));
  }
  return value;
}

/**
 * Redact a request body for HAR `postData` (only called when the user
 * explicitly enabled body capture). JSON and form bodies are redacted
 * field-by-field; anything else is omitted entirely, and unparseable JSON is
 * omitted rather than risk leaking partial secrets.
 */
export function redactPostData(postData, mimeType = "", maxBytes = 65536) {
  if (!postData) return null;
  const text = String(postData).slice(0, maxBytes);
  const lowerMime = String(mimeType).toLowerCase();

  if (lowerMime.includes("application/json")) {
    try {
      return JSON.stringify(recursivelyRedact(JSON.parse(text)));
    } catch {
      return "[UNPARSEABLE JSON BODY OMITTED]";
    }
  }

  if (lowerMime.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(text);
    for (const [name] of params.entries()) {
      if (isSensitiveName(name)) params.set(name, REDACTED);
    }
    return params.toString();
  }

  return "[NON-STRUCTURED REQUEST BODY OMITTED]";
}

/**
 * Decide what a recorded DOM input event may store. Password fields are
 * NEVER recorded; other values only when the user opted in. Always returns
 * the value length so guides can still say "N characters were typed".
 */
export function redactFieldValue(element, allowFieldValues = false) {
  const type = String(element?.type || "").toLowerCase();
  const value = String(element?.value || "");
  if (type === "password") return { value: undefined, valueLength: value.length, redacted: true };
  if (!allowFieldValues) return { value: undefined, valueLength: value.length, redacted: true };
  return { value: value.slice(0, 4096), valueLength: value.length, redacted: false };
}

export { REDACTED };
