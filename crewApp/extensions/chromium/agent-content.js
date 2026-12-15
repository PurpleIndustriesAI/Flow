/* Compact DOM observation and verified page actions for Flow. */
(() => {
  "use strict";
  if (globalThis.ListeriaAWSAgentContent) return;

  const MAX_INTERACTIVE = 250;
  const MAX_TEXT = 180;
  const MAX_PAGE_TEXT = 24_000;
  const MAX_HEADINGS = 64;
  const INTERACTIVE = [
    "a[href]", "button", "input", "select", "textarea", "summary",
    "[role]", "[tabindex]", "[contenteditable='true']",
  ].join(",");
  let generationCounter = 1;
  let generation = `page-${Date.now().toString(36)}-${generationCounter}`;
  let references = new Map();

  function invalidate() {
    generationCounter += 1;
    generation = `page-${Date.now().toString(36)}-${generationCounter}`;
    references = new Map();
  }

  function normalizeText(value, limit = MAX_TEXT) {
    return String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
  }

  function visible(element) {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  }

  function passwordValues() {
    return [...document.querySelectorAll("input[type='password']")]
      .map((input) => String(input.value || ""))
      .filter(Boolean)
      .sort((left, right) => right.length - left.length);
  }

  function redactPasswordValues(text, sensitiveValues = passwordValues()) {
    let safe = String(text || "");
    for (const value of sensitiveValues) {
      if (value) safe = safe.replaceAll(value, "[redacted password]");
    }
    return safe;
  }

  function safePageUrl() {
    try {
      const url = new URL(location.href);
      return `${url.origin}${url.pathname}`.slice(0, 2_000);
    } catch {
      return "";
    }
  }

  function accessibleName(element, sensitiveValues) {
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const named = labelledBy.split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent)
        .filter(Boolean)
        .join(" ");
      if (named) return normalizeText(redactPasswordValues(named, sensitiveValues));
    }
    if (element.labels?.length) {
      const named = [...element.labels].map((item) => item.textContent).join(" ");
      if (named.trim()) return normalizeText(redactPasswordValues(named, sensitiveValues));
    }
    return normalizeText(redactPasswordValues(
      element.getAttribute("aria-label")
        || element.getAttribute("alt")
        || element.getAttribute("title")
        || element.getAttribute("placeholder")
      || element.textContent,
      sensitiveValues,
    ));
  }

  function roleFor(element) {
    const explicit = element.getAttribute("role");
    if (explicit) return explicit;
    const tag = element.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button" || element.type === "button" || element.type === "submit") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") return ["checkbox", "radio"].includes(element.type) ? element.type : "textbox";
    return tag;
  }

  function safeAttributes(element, sensitiveValues) {
    const output = {};
    for (const name of ["type", "name", "placeholder", "autocomplete", "inputmode", "maxlength", "href"]) {
      const raw = element.getAttribute(name);
      if (!raw) continue;
      if (name === "href") {
        try {
          const url = new URL(raw, location.href);
          output.href = `${url.origin}${url.pathname}`.slice(0, 300);
        } catch {
          // Ignore malformed links.
        }
      } else {
        output[name] = normalizeText(redactPasswordValues(raw, sensitiveValues), 120);
      }
    }
    return output;
  }

  function framePath() {
    const path = [];
    let current = window;
    try {
      while (current !== current.top && current.frameElement) {
        const parent = current.parent;
        path.unshift([...parent.document.querySelectorAll("iframe,frame")].indexOf(current.frameElement));
        current = parent;
      }
    } catch {
      path.unshift("cross_origin");
    }
    return path;
  }

  function recordFor(element, index, sensitiveValues) {
    const rect = element.getBoundingClientRect();
    const ref = `${generation}:${index}`;
    references.set(ref, element);
    element.setAttribute("data-listeriaaws-agent-ref", ref);
    const password = element instanceof HTMLInputElement && element.type === "password";
    const hasValue = "value" in element;
    return {
      ref,
      role: roleFor(element),
      name: accessibleName(element, sensitiveValues),
      state: {
        disabled: Boolean(element.disabled || element.getAttribute("aria-disabled") === "true"),
        checked: "checked" in element ? Boolean(element.checked) : undefined,
        selected: "selected" in element ? Boolean(element.selected) : undefined,
        expanded: element.getAttribute("aria-expanded") || undefined,
      },
      value_metadata: hasValue ? {
        password,
        value_length: password ? 0 : String(element.value || "").length,
      } : undefined,
      attributes: safeAttributes(element, sensitiveValues),
      rect: {
        x: Math.round(rect.x), y: Math.round(rect.y),
        width: Math.round(rect.width), height: Math.round(rect.height),
      },
    };
  }

  function observe() {
    references = new Map();
    const sensitiveValues = passwordValues();
    const visibleInteractive = [...document.querySelectorAll(INTERACTIVE)].filter(visible);
    const interactive = visibleInteractive
      .slice(0, MAX_INTERACTIVE)
      .map((element, index) => recordFor(element, index, sensitiveValues));
    const visibleHeadings = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")].filter(visible);
    const headings = visibleHeadings
      .map((element) => ({
        level: Number(element.tagName.slice(1)),
        text: normalizeText(redactPasswordValues(
          element.innerText || element.textContent,
          sensitiveValues,
        ), 500),
      }))
      .filter(({ text }) => text)
      .slice(0, MAX_HEADINGS);
    const fullPageText = normalizeText(
      redactPasswordValues(document.body?.innerText, sensitiveValues),
      Number.MAX_SAFE_INTEGER,
    );
    return {
      generation,
      url: safePageUrl(),
      title: normalizeText(redactPasswordValues(document.title, sensitiveValues), 300),
      ready_state: document.readyState,
      viewport: { width: innerWidth, height: innerHeight },
      zoom: Number(window.devicePixelRatio) || 1,
      scroll: { x: window.scrollX, y: window.scrollY },
      frame_path: framePath(),
      page_text: fullPageText.slice(0, MAX_PAGE_TEXT),
      headings,
      interactive,
      truncation: {
        interactive: visibleInteractive.length > MAX_INTERACTIVE,
        headings: visibleHeadings.length > MAX_HEADINGS,
        page_text: fullPageText.length > MAX_PAGE_TEXT,
      },
      truncated: visibleInteractive.length > MAX_INTERACTIVE
        || visibleHeadings.length > MAX_HEADINGS
        || fullPageText.length > MAX_PAGE_TEXT,
    };
  }

  function targetFor(ref) {
    if (typeof ref !== "string" || !ref.startsWith(`${generation}:`)) {
      throw new Error(`stale_element: ${ref || "missing ref"}`);
    }
    const element = references.get(ref);
    if (!element?.isConnected) throw new Error(`stale_element: ${ref}`);
    return element;
  }

  function setNativeValue(element, value) {
    const prototype = element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function pageAction(action, argumentsValue = {}) {
    const element = argumentsValue.ref ? targetFor(argumentsValue.ref) : null;
    const rect = element?.getBoundingClientRect();
    if (rect) globalThis.ListeriaAWSAgentCursor?.moveToRect(rect, action.replaceAll("_", " "));
    let result = null;
    switch (action) {
      case "observe": return { dispatched: true, target: null, result: observe() };
      case "click": element.click(); globalThis.ListeriaAWSAgentCursor?.pulse(); break;
      case "double_click":
        element.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, view: window }));
        globalThis.ListeriaAWSAgentCursor?.pulse();
        break;
      case "hover":
        element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, view: window }));
        element.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, view: window }));
        break;
      case "focus": element.focus(); break;
      case "type":
        if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
          throw new Error("target_not_editable: type requires an input or textarea");
        }
        setNativeValue(element, `${element.value || ""}${String(argumentsValue.text || "")}`);
        break;
      case "clear":
        if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
          throw new Error("target_not_editable: clear requires an input or textarea");
        }
        setNativeValue(element, "");
        break;
      case "select":
        if (!(element instanceof HTMLSelectElement)) throw new Error("target_not_select: select requires a select element");
        element.value = String(argumentsValue.value ?? "");
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
        break;
      case "press": {
        const key = String(argumentsValue.key || "");
        if (!key || key.length > 40) throw new Error("invalid_key: press requires a bounded key name");
        (element || document.activeElement || document.body).dispatchEvent(
          new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true }),
        );
        (element || document.activeElement || document.body).dispatchEvent(
          new KeyboardEvent("keyup", { key, code: key, bubbles: true, cancelable: true }),
        );
        break;
      }
      case "scroll": {
        const direction = argumentsValue.direction;
        if (direction != null && !["up", "down", "left", "right"].includes(direction)) {
          throw new Error("invalid_request: scroll direction must be up, down, left, or right");
        }
        if (element && direction == null && argumentsValue.x == null && argumentsValue.y == null) {
          element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
          result = { x: window.scrollX, y: window.scrollY };
          break;
        }
        const width = element?.clientWidth || window.innerWidth;
        const height = element?.clientHeight || window.innerHeight;
        const x = Math.max(-100_000, Math.min(100_000, Number(argumentsValue.x ?? (direction === "left" ? -width * 0.8 : direction === "right" ? width * 0.8 : 0)) || 0));
        const y = Math.max(-100_000, Math.min(100_000, Number(argumentsValue.y ?? (direction === "up" ? -height * 0.8 : direction === "down" ? height * 0.8 : 0)) || 0));
        if (element) element.scrollBy({ left: x, top: y, behavior: "instant" });
        else window.scrollBy({ left: x, top: y, behavior: "instant" });
        result = { x: window.scrollX, y: window.scrollY };
        break;
      }
      case "wait": {
        const milliseconds = Math.max(0, Math.min(10_000, Number(argumentsValue.milliseconds ?? argumentsValue.ms) || 0));
        await new Promise((resolve) => setTimeout(resolve, milliseconds));
        result = { milliseconds };
        break;
      }
      default: throw new Error(`unsupported_page_action: ${action}`);
    }
    return { dispatched: true, target: argumentsValue.ref || null, result };
  }

  const observer = new MutationObserver((records) => {
    if (records.some((record) => record.type === "childList"
      || (record.type === "attributes" && record.attributeName !== "data-listeriaaws-agent-ref"))) invalidate();
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true });
  addEventListener("pageshow", invalidate);
  addEventListener("hashchange", invalidate);
  addEventListener("popstate", invalidate);

  const runtime = globalThis.browser?.runtime || globalThis.chrome?.runtime;
  runtime?.onMessage?.addListener((message) => {
    if (message?.type === "agent.observe") return Promise.resolve(observe());
    if (message?.type === "agent.page_action") {
      return pageAction(message.action, message.arguments).catch((error) => ({
        error: { code: String(error.message || error).split(":")[0], message: String(error.message || error) },
      }));
    }
    if (message?.type === "agent.cursor.remove") globalThis.ListeriaAWSAgentCursor?.remove();
    return undefined;
  });

  globalThis.ListeriaAWSAgentContent = Object.freeze({ observe, pageAction, invalidate });
})();
