/* Shared consent rules for the packaged browser builds. */
(() => {
  const fields = Object.freeze(["crewControlAllowed", "crewControlDuration", "crewControlGrantedAt", "crewControlExpiresAt"]);
  const defaults = Object.freeze({ crewControlAllowed: false, crewControlDuration: "permanent", crewControlGrantedAt: 0, crewControlExpiresAt: 0 });
  const durations = new Set(["3", "6", "12", "permanent", "off"]);

  function createGrant(duration, now = Date.now()) {
    if (!durations.has(duration)) throw new Error("Choose a valid access duration.");
    if (!Number.isSafeInteger(now) || now <= 0) throw new Error("The current time is invalid.");
    if (duration === "off") return { ...defaults };
    return {
      crewControlAllowed: true,
      crewControlDuration: duration,
      crewControlGrantedAt: now,
      crewControlExpiresAt: duration === "permanent" ? 0 : now + Number(duration) * 3600000,
    };
  }

  function assertAllowed(settings, now = Date.now()) {
    if (settings.crewControlAllowed !== true) throw new Error("policy: Crew control is off. Grant access in Flow Extension Settings.");
    const duration = settings.crewControlDuration === undefined ? "permanent" : settings.crewControlDuration;
    const issued = settings.crewControlGrantedAt === undefined ? 0 : settings.crewControlGrantedAt;
    const expiry = settings.crewControlExpiresAt === undefined ? 0 : settings.crewControlExpiresAt;
    if (duration === "permanent" && expiry === 0 && Number.isSafeInteger(issued) && issued >= 0) return;
    if (!["3", "6", "12"].includes(duration) || !Number.isSafeInteger(issued) || issued <= 0 ||
        !Number.isSafeInteger(expiry) || expiry !== issued + Number(duration) * 3600000 ||
        !Number.isSafeInteger(now) || now < issued) {
      throw new Error("policy: Flow access grant is invalid. Grant access again in Settings.");
    }
    if (now >= expiry) throw new Error("policy: Flow access has expired. Renew access in Flow Extension Settings.");
  }

  function assertOwner(sender, runtime) {
    if (sender?.id !== runtime.id || sender?.url !== runtime.getURL("popup.html")) {
      throw new Error("policy: Only the Flow Extension popup can change browser access.");
    }
  }

  function assertSettingsPatch(settings) {
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("Invalid settings.");
    if (fields.some(field => Object.hasOwn(settings, field))) {
      throw new Error("Use the browser access controls to change consent.");
    }
  }

  function webUrl(value, allowBlank = false) {
    if (allowBlank && (value === undefined || value === "" || value === "about:blank")) return "about:blank";
    let url;
    try { url = new URL(String(value || "")); }
    catch { throw new Error("policy: A valid HTTP or HTTPS URL is required."); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("policy: Use an HTTP or HTTPS URL without embedded credentials.");
    }
    return url.href;
  }

  globalThis.FlowControlAccess = Object.freeze({ fields, defaults, createGrant, assertAllowed, assertOwner, assertSettingsPatch, webUrl });
})();
