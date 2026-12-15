/**
 * Flow Firefox content script — DOM event capture.
 *
 * Functionally identical to the Chrome content.js. The ONLY difference:
 * - Uses `browser.runtime.sendMessage` instead of `chrome.runtime.sendMessage`
 *   (Firefox's browser.* API is Promise-based natively)
 *
 * Injected at document_start into every frame. While recording is active,
 * user actions are converted into `dom.event` messages that the background
 * script relays to the desktop bridge as `browser.action` events.
 *
 * Privacy: typed VALUES are withheld by default (only value_length is sent);
 * password fields never emit values regardless of settings.
 */
(() => {
  if (globalThis.__listeriaContentLoaded) return;
  globalThis.__listeriaContentLoaded = true;

  let running = false;
  let settings = { captureFieldValues: false };
  let inputTimer = null;
  let scrollTimer = null;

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

  function labelFor(element) {
    if (!(element instanceof Element)) return "";
    const aria = element.getAttribute("aria-label");
    if (aria) return aria.trim().slice(0, 200);
    if (element.labels?.length) return [...element.labels].map((l) => l.innerText.trim()).join(" ").slice(0, 200);
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      return labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" ").trim().slice(0, 200);
    }
    return (element.innerText || element.getAttribute("title") || element.getAttribute("placeholder") || "")
      .trim().replace(/\s+/g, " ").slice(0, 200);
  }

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

  function send(kind, payload = {}) {
    if (!running) return;
    browser.runtime.sendMessage({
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
    const target = event.target?.closest?.("button,a,input,select,textarea,[role],[data-testid]") || event.target;
    send("browser.click", { element: descriptor(target), button: event.button, ...pointerMeta(event) });
  }, true);

  document.addEventListener("dblclick", (event) => {
    send("browser.double_click", { element: descriptor(event.target), button: event.button, ...pointerMeta(event) });
  }, true);

  document.addEventListener("input", (event) => {
    clearTimeout(inputTimer);
    const element = event.target;
    inputTimer = setTimeout(() => {
      const value = String(element?.value || "");
      const isPassword = (element?.type || "").toLowerCase() === "password";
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
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      send("browser.scroll", { x: Math.round(scrollX), y: Math.round(scrollY) });
    }, 250);
  }, true);

  // SPA navigation tracking
  window.addEventListener("hashchange", () => send("browser.navigation", { navigation_type: "hashchange" }));
  window.addEventListener("popstate", () => send("browser.navigation", { navigation_type: "popstate" }));
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      send("browser.navigation", { navigation_type: "url-change" });
    }
  }, 500);

  // Capture control from the background script
  browser.runtime.onMessage.addListener((message) => {
    if (message?.type === "recorder.start") {
      running = true;
      settings = { ...settings, ...(message.settings || {}) };
      send("browser.page", { navigation_type: "capture-start" });
    }
    if (message?.type === "recorder.stop") running = false;
  });
})();
