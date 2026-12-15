/**
 * Flow content script — DOM event capture (extension capture stage).
 *
 * ARCHITECTURE NOTE (LIST-072): This script has ONE Chrome-specific
 * dependency: `chrome.runtime.sendMessage` (the transport to relay events
 * to the service worker). Everything else — the event listeners, the
 * selector builder, the element labelling, the viewport coordinate
 * extraction — is pure DOM JavaScript that could run in ANY browser context.
 *
 * For extensionless CDP mode, this script can be injected via
 * `Page.addScriptToEvaluateOnNewDocument` and the transport replaced with:
 *   - A WebSocket to the configured Flow bridge
 *   - A fetch() POST to the configured Flow REST endpoint
 *   - A CDP Runtime.binding callback (zero-network, fastest)
 *
 * Current mode: Injected at document_start into every frame. While recording is active
 * (toggled by recorder.start/recorder.stop from the service worker), user
 * actions are converted into `dom.event` messages that background.js relays
 * to the desktop as `browser.action` bridge events.
 *
 * PRIVACY: typed VALUES are withheld by default (only value_length is sent);
 * password fields never emit values regardless of settings. Event listeners
 * use the capture phase so single-page apps that stop propagation are still
 * recorded.
 */
(() => {
  // Guard against double injection (background.js re-injects on demand).
  if (globalThis.__listeriaContentLoaded) return;
  globalThis.__listeriaContentLoaded = true;

  let running = false;
  let settings = { captureFieldValues: false };
  let inputTimer = null;
  let scrollTimer = null;

  /**
   * Build the most stable CSS selector available for an element, preferring
   * human-meaningful anchors (id, data-testid, aria-label, name) over
   * positional paths. Framework-generated ids (ember/react/vue/numeric) are
   * skipped because they change between deploys.
   */
  function selectorFor(element) {
    if (!(element instanceof Element)) return "";
    if (element.id && !/^(:?ember|react|vue|generated|\d)/i.test(element.id)) {
      return `#${CSS.escape(element.id)}`;
    }
    for (const attribute of ["data-testid", "data-test", "aria-label", "name"]) {
      const value = element.getAttribute(attribute);
      if (value) return `${element.tagName.toLowerCase()}[${attribute}="${CSS.escape(value)}"]`;
    }
    const parts = [];
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE && parts.length < 6) {
      let part = current.tagName.toLowerCase();
      const siblings = current.parentElement
        ? [...current.parentElement.children].filter((child) => child.tagName === current.tagName)
        : [];
      if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
      parts.unshift(part);
      current = current.parentElement;
    }
    return parts.join(" > ");
  }

  /**
   * Best-effort human-readable label for guide step text (aria-label,
   * associated <label>, aria-labelledby, then inner text/title/placeholder),
   * capped at 200 chars. Still used where a LONGER descriptive label is
   * tolerable; click targets go through the strict concise builder in
   * labels.js (LIST-040).
   */
  function labelFor(element) {
    if (!(element instanceof Element)) return "";
    const aria = element.getAttribute("aria-label");
    if (aria) return aria.trim().slice(0, 200);
    if (element.labels?.length) return [...element.labels].map((label) => label.innerText.trim()).join(" ").slice(0, 200);
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      return labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" ").trim().slice(0, 200);
    }
    return (element.innerText || element.getAttribute("title") || element.getAttribute("placeholder") || "")
      .trim().replace(/\s+/g, " ").slice(0, 200);
  }

  /** Compact element description attached to every DOM event payload.
   *  `label` is the CONCISE click-target label (LIST-040, ~60 chars max,
   *  labels.js) so a click on a large container can never dump half a page
   *  of text into a step; `description` keeps the longer labelFor variant
   *  for consumers that want more context. */
  function descriptor(element) {
    const rect = element?.getBoundingClientRect?.();
    return {
      selector: selectorFor(element),
      tag: element?.tagName?.toLowerCase() || "",
      role: element?.getAttribute?.("role") || "",
      label: globalThis.ListeriaLabels?.conciseLabel(element) || "",
      description: labelFor(element),
      input_type: element?.type || "",
      bounds: rect ? {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      } : null
    };
  }

  /** Relay an event to the service worker; dropped silently when idle. */
  function send(kind, payload = {}) {
    if (!running) return;
    chrome.runtime.sendMessage({
      type: "dom.event",
      occurred_at: new Date().toISOString(),
      payload: {
        kind,
        url: location.href,
        title: document.title,
        ...payload
      }
    }).catch(() => {});
  }

  // LIST-054: pointer payloads carry the raw pointer position in VIEWPORT
  // CSS px plus the device pixel ratio, so the desktop side can translate
  // the click into screen coordinates (tagged space "viewport" there).
  // scroll offsets document the page position at click time for debugging.
  function pointerMeta(event) {
    return {
      x: Math.round(event.clientX),
      y: Math.round(event.clientY),
      dpr: window.devicePixelRatio || 1,
      scroll_x: Math.round(window.scrollX),
      scroll_y: Math.round(window.scrollY)
    };
  }

  document.addEventListener("click", (event) => {
    // Normalize to the nearest actionable ancestor so icon-span clicks still
    // reference the button/link the user meant.
    const target = event.target?.closest?.("button,a,input,select,textarea,[role],[data-testid]") || event.target;
    send("browser.click", { element: descriptor(target), button: event.button, ...pointerMeta(event) });
  }, true);

  document.addEventListener("dblclick", (event) => {
    send("browser.double_click", { element: descriptor(event.target), button: event.button, ...pointerMeta(event) });
  }, true);

  document.addEventListener("input", (event) => {
    // Debounce keystrokes into one event per 500 ms pause; the VALUE is only
    // included when captureFieldValues is on and the field is not a password.
    clearTimeout(inputTimer);
    const element = event.target;
    inputTimer = setTimeout(() => {
      const value = String(element?.value || "");
      const isPassword = String(element?.type || "").toLowerCase() === "password";
      send("browser.input", {
        element: descriptor(element),
        value_length: value.length,
        value: settings.captureFieldValues && !isPassword ? value.slice(0, 4096) : undefined,
        redacted: isPassword || !settings.captureFieldValues
      });
    }, 500);
  }, true);

  document.addEventListener("change", (event) => {
    send("browser.change", { element: descriptor(event.target) });
  }, true);

  document.addEventListener("submit", (event) => {
    send("browser.submit", { element: descriptor(event.target) });
  }, true);

  document.addEventListener("scroll", () => {
    // Scroll storms collapse into one event per 250 ms pause.
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      send("browser.scroll", { x: Math.round(scrollX), y: Math.round(scrollY) });
    }, 250);
  }, true);

  // SPA navigations never reload the page, so track them via history events
  // plus a URL poll (covers history.pushState, which fires no event).
  window.addEventListener("hashchange", () => send("browser.navigation", { navigation_type: "hashchange" }));
  window.addEventListener("popstate", () => send("browser.navigation", { navigation_type: "popstate" }));
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      send("browser.navigation", { navigation_type: "url-change" });
    }
  }, 500);

  // Capture control from the service worker.
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "recorder.start") {
      running = true;
      settings = { ...settings, ...(message.settings || {}) };
      send("browser.page", { navigation_type: "capture-start" });
    }
    if (message?.type === "recorder.stop") running = false;
  });
})();
