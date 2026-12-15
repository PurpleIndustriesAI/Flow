/* Browser-neutral execution broker for Flow WebExtensions. */
(() => {
  "use strict";

  const PROTOCOL_VERSION = 2;
  const MAX_COMPLETED_ACTIONS = 256;
  const MAX_OBSERVED_FRAMES = 8;
  const MAX_FRAME_INTERACTIVE = 160;
  const MAX_FRAME_TEXT = 24_000;
  const SUPPORTED_TOOLS = new Set([
    "observe", "navigate", "reload", "back", "forward", "click",
    "double_click", "hover", "focus", "type", "clear", "select",
    "press", "scroll", "wait", "screenshot", "tab_list", "tab_open",
    "tab_select", "tab_close", "window_list", "window_open", "download",
    "upload_choose",
  ]);

  function typedError(code, message) {
    const error = new Error(`${code}: ${message}`);
    error.code = code;
    return error;
  }

  function mergeFrameObservations(observations, metadata = {}) {
    const source = Array.isArray(observations) ? [...observations] : [];
    const frames = source
      .filter((entry) => entry?.result && Number.isInteger(entry.frame_id))
      .sort((left, right) => (left.frame_id === 0 ? -1 : right.frame_id === 0 ? 1 : left.frame_id - right.frame_id))
      .slice(0, MAX_OBSERVED_FRAMES)
      .map((entry) => {
        const result = entry.result;
        return {
          frame_id: entry.frame_id,
          parent_frame_id: Number.isInteger(entry.parent_frame_id) ? entry.parent_frame_id : -1,
          generation: String(result.generation || ""),
          url: String(result.url || "").slice(0, 2_000),
          title: String(result.title || "").slice(0, 500),
          ready_state: result.ready_state,
          viewport: result.viewport,
          zoom: result.zoom,
          scroll: result.scroll,
          frame_path: result.frame_path,
          page_text: String(result.page_text || "").slice(0, MAX_FRAME_TEXT),
          headings: Array.isArray(result.headings) ? result.headings.slice(0, 64) : [],
          interactive: (Array.isArray(result.interactive) ? result.interactive : [])
            .slice(0, MAX_FRAME_INTERACTIVE)
            .map((control) => ({
              ...control,
              frame_id: entry.frame_id,
              ...(entry.frame_id !== 0 && control?.attributes?.type === "file"
                ? { unsupported_actions: ["upload_choose"] }
                : {}),
            })),
          truncated: Boolean(result.truncated)
            || (Array.isArray(result.interactive) && result.interactive.length > MAX_FRAME_INTERACTIVE),
        };
      });
    const top = frames.find(({ frame_id: frameId }) => frameId === 0) || frames[0] || {};
    const totalFrames = Math.max(source.length, Number(metadata.total_frames) || 0);
    const frameErrors = (Array.isArray(metadata.frame_errors) ? metadata.frame_errors : [])
      .filter((entry) => Number.isInteger(entry?.frame_id))
      .slice(0, MAX_OBSERVED_FRAMES)
      .map((entry) => ({
        frame_id: entry.frame_id,
        parent_frame_id: Number.isInteger(entry.parent_frame_id) ? entry.parent_frame_id : -1,
        error: String(entry.error || "frame observation failed").slice(0, 500),
      }));
    return {
      ...top,
      frames,
      total_frames: totalFrames,
      frames_truncated: totalFrames > MAX_OBSERVED_FRAMES,
      frame_errors: frameErrors,
    };
  }

  function validateRequest(request, adapter) {
    if (!request || request.protocol_version !== PROTOCOL_VERSION) {
      throw typedError("unsupported_protocol", `expected protocol ${PROTOCOL_VERSION}`);
    }
    if (!request.run_id || !request.action_id || !SUPPORTED_TOOLS.has(request.tool)) {
      throw typedError("invalid_request", "run_id, action_id, and a supported tool are required");
    }
    const scope = request.scope || {};
    if (scope.kind !== "extension_browser") {
      throw typedError("scope_violation", "the extension executor accepts extension_browser scope only");
    }
    if (adapter.scope?.runtimeId && scope.runtime_id !== adapter.scope.runtimeId) {
      throw typedError("scope_violation", "runtime_id does not match this extension runtime");
    }
    if (adapter.scope?.clientId && scope.client_id !== adapter.scope.clientId) {
      throw typedError("scope_violation", "client_id does not match this paired client");
    }
    const ref = request.arguments?.ref;
    if (typeof ref === "string") {
      const separator = ref.lastIndexOf(":");
      const refGeneration = separator > 0 ? ref.slice(0, separator) : "";
      const current = adapter.currentGeneration?.(request);
      if (!refGeneration || (current && refGeneration !== current)) {
        throw typedError("stale_element", `reference ${ref} is not from the current observation`);
      }
    }
  }

  function withDeadline(promise, deadlineMs) {
    const bounded = Math.max(1, Math.min(Number(deadlineMs) || 30_000, 300_000));
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(typedError("timeout", `action exceeded ${bounded} ms`)), bounded);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function createExecutor(adapter) {
    if (!adapter || typeof adapter.execute !== "function" || typeof adapter.observe !== "function") {
      throw new TypeError("adapter.execute and adapter.observe are required");
    }
    const completed = new Map();
    const pending = new Map();

    function remember(actionId, result) {
      completed.set(actionId, result);
      while (completed.size > MAX_COMPLETED_ACTIONS) {
        completed.delete(completed.keys().next().value);
      }
    }

    async function run(request) {
      validateRequest(request, adapter);
      const started = Date.now();
      const before = await withDeadline(Promise.resolve(adapter.observe(request)), request.deadline_ms);
      const dispatched = await withDeadline(Promise.resolve(adapter.execute(request)), request.deadline_ms);
      const after = await withDeadline(Promise.resolve(adapter.observe(request)), request.deadline_ms);
      const verified = adapter.verify
        ? await withDeadline(Promise.resolve(adapter.verify(request, dispatched, before, after)), request.deadline_ms)
        : Boolean(dispatched?.dispatched);
      if (!verified) {
        throw typedError("verification_failed", `${request.tool} did not produce its expected postcondition`);
      }
      return {
        protocol_version: PROTOCOL_VERSION,
        run_id: request.run_id,
        action_id: request.action_id,
        dispatched: Boolean(dispatched?.dispatched),
        verified: true,
        target: dispatched?.target ?? request.arguments?.ref ?? null,
        before,
        after,
        duration_ms: Math.max(0, Date.now() - started),
        warnings: Array.isArray(dispatched?.warnings) ? dispatched.warnings.slice(0, 16) : [],
        result: dispatched?.result ?? null,
      };
    }

    function execute(request) {
      const actionId = request?.action_id;
      if (actionId && completed.has(actionId)) return Promise.resolve(completed.get(actionId));
      if (actionId && pending.has(actionId)) return pending.get(actionId);
      const operation = run(request).then((result) => {
        remember(request.action_id, result);
        return result;
      }).finally(() => {
        if (actionId) pending.delete(actionId);
      });
      if (actionId) pending.set(actionId, operation);
      return operation;
    }

    return {
      execute,
      clearCompleted: () => completed.clear(),
      supportedTools: () => [...SUPPORTED_TOOLS],
    };
  }

  globalThis.ListeriaAWSAgentCore = Object.freeze({
    PROTOCOL_VERSION,
    createExecutor,
    mergeFrameObservations,
    typedError,
  });
})();
