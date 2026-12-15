/* Visible, page-local cursor for Flow agent activity. */
(() => {
  "use strict";
  if (globalThis.ListeriaAWSAgentCursor) return;

  const HOST_ID = "listeriaaws-agent-cursor-host";
  let host;
  let pointer;
  let label;
  let status;

  function ensure() {
    if (host?.isConnected) return;
    host = document.createElement("div");
    host.id = HOST_ID;
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;contain:strict";
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; }
      .cursor { position: fixed; left: 0; top: 0; width: 18px; height: 24px;
        transform: translate3d(-100px,-100px,0); transition: transform 140ms ease-out;
        filter: drop-shadow(0 2px 5px rgba(0,0,0,.42)); pointer-events: none; }
      .pointer { width: 0; height: 0; border-top: 18px solid #7657ff;
        border-right: 11px solid transparent; transform: rotate(-12deg); }
      .label { position: absolute; left: 15px; top: 15px; white-space: nowrap;
        border: 1px solid rgba(255,255,255,.28); border-radius: 7px;
        background: #21183f; color: #fff; padding: 4px 7px;
        font: 600 11px/1.2 system-ui, sans-serif; letter-spacing: .01em; }
      .status { display: inline-block; width: 7px; height: 7px; margin-right: 5px;
        border-radius: 50%; background: #8f7aff; box-shadow: 0 0 0 2px rgba(143,122,255,.2); }
      .pulse { position: absolute; left: -7px; top: -7px; width: 28px; height: 28px;
        border: 2px solid #9c89ff; border-radius: 50%; animation: pulse 420ms ease-out both; }
      @keyframes pulse { from { opacity: .9; transform: scale(.35); } to { opacity: 0; transform: scale(1.35); } }
      @media (prefers-reduced-motion: reduce) { .cursor { transition: none; } .pulse { animation-duration: 1ms; } }
    `;
    pointer = document.createElement("div");
    pointer.className = "cursor";
    const arrow = document.createElement("div");
    arrow.className = "pointer";
    label = document.createElement("div");
    label.className = "label";
    status = document.createElement("span");
    status.className = "status";
    label.append(status, document.createTextNode("Flow agent"));
    pointer.append(arrow, label);
    shadow.append(style, pointer);
    (document.documentElement || document.body).append(host);
  }

  function frameCoordinates(rect) {
    let viewportX = rect.left + rect.width / 2;
    let viewportY = rect.top + rect.height / 2;
    let current = window;
    try {
      while (current !== current.top && current.frameElement) {
        const frame = current.frameElement.getBoundingClientRect();
        viewportX += frame.left;
        viewportY += frame.top;
        current = current.parent;
      }
    } catch {
      // Cross-origin frames render their own local overlay.
    }
    const scale = Number(window.devicePixelRatio) || 1;
    return {
      viewportX,
      viewportY,
      pageX: viewportX + (window.scrollX || 0),
      pageY: viewportY + (window.scrollY || 0),
      deviceX: Math.round(viewportX * scale),
      deviceY: Math.round(viewportY * scale),
      devicePixelRatio: scale,
    };
  }

  function moveToRect(rect, text = "Flow agent") {
    ensure();
    const point = frameCoordinates(rect);
    pointer.style.transform = `translate3d(${Math.round(point.viewportX)}px,${Math.round(point.viewportY)}px,0)`;
    label.lastChild.textContent = text.slice(0, 80);
    return point;
  }

  function setStatus(kind) {
    ensure();
    status.style.background = kind === "error" ? "#ff5d73" : kind === "done" ? "#57d49b" : "#8f7aff";
  }

  function pulse() {
    ensure();
    const ring = document.createElement("div");
    ring.className = "pulse";
    pointer.append(ring);
    setTimeout(() => ring.remove(), 500);
  }

  function remove() {
    host?.remove();
    host = pointer = label = status = undefined;
  }

  globalThis.ListeriaAWSAgentCursor = Object.freeze({
    moveToRect,
    pulse,
    setStatus,
    remove,
    frameCoordinates,
  });
})();
