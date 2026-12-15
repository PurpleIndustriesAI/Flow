/* Runs only in the owner opened popup. No grant is made on load. */
(() => {
  const api = globalThis.browser || globalThis.chrome;
  const duration = document.getElementById("crewControlDuration");
  const grant = document.getElementById("crewControlGrant");
  const revoke = document.getElementById("crewControlRevoke");
  const status = document.getElementById("crewControlStatus");
  let settings = { ...FlowControlAccess.defaults };
  let expiryTimer;
  let busy = false;

  function render() {
    clearTimeout(expiryTimer);
    let allowed = false;
    try {
      FlowControlAccess.assertAllowed(settings);
      allowed = true;
      status.textContent = settings.crewControlDuration === "permanent"
        ? "Permanent access is on. You can revoke it at any time."
        : "Access expires " + new Date(settings.crewControlExpiresAt).toLocaleString() + ".";
    } catch (error) {
      status.textContent = error.message.replace(/^policy: /, "");
    }
    duration.disabled = busy;
    grant.disabled = busy;
    revoke.disabled = busy || settings.crewControlAllowed !== true;
    grant.textContent = allowed ? "Renew access" : "Grant access";
    if (allowed && settings.crewControlExpiresAt > Date.now()) {
      expiryTimer = setTimeout(render, settings.crewControlExpiresAt - Date.now());
    }
  }

  async function refresh(initial = false) {
    settings = { ...FlowControlAccess.defaults, ...(await api.storage.local.get(FlowControlAccess.defaults)) };
    if (initial) duration.value = settings.crewControlAllowed === true ? settings.crewControlDuration : "3";
    render();
  }

  async function change(value) {
    busy = true;
    render();
    try {
      const result = await api.runtime.sendMessage({ type: "control.access", duration: value });
      if (!result?.ok) throw new Error(result?.error || "Access was not saved.");
      await refresh();
    } catch (error) {
      document.getElementById("error").textContent = error.message;
    } finally {
      busy = false;
      render();
    }
  }

  grant.addEventListener("click", () => change(duration.value));
  revoke.addEventListener("click", () => change("off"));
  const onChange = (changes, area) => {
    if (area === "local" && FlowControlAccess.fields.some(field => Object.hasOwn(changes, field))) {
      refresh().catch(error => { status.textContent = error.message; });
    }
  };
  api.storage.onChanged.addListener(onChange);
  addEventListener("pagehide", () => { clearTimeout(expiryTimer); api.storage.onChanged.removeListener(onChange); });
  refresh(true).catch(error => { status.textContent = error.message; });
})();
