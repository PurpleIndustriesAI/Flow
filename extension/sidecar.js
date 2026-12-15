// Keep the existing popout bookmark on the current shared controls.
const api = globalThis.browser || globalThis.chrome;
location.replace(api.runtime.getURL("popup.html"));
