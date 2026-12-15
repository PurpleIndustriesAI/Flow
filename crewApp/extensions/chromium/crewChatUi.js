/* Local navigation only. Crew owns provider selection and authentication. */
(() => {
  const api = globalThis.browser || globalThis.chrome;
  const address = document.getElementById("crewChatAddress");
  const button = document.getElementById("crewChatOpen");
  const error = document.getElementById("error");
  const drawer = document.getElementById("settings");
  const fallback = "http://127.0.0.1:5486";

  function crewUrl(value) {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) ||
        !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash ||
        !["", "/"].includes(url.pathname)) {
      throw new Error("Enter the local Crew address, without a path or login details.");
    }
    return url.origin;
  }

  async function save() {
    const origin = crewUrl(address.value.trim());
    await api.storage.local.set({ crewDashboardAddress: origin });
    return origin;
  }
  api.storage.local.get({ crewDashboardAddress: fallback }).then(settings => {
    address.value = settings.crewDashboardAddress;
  }).catch(failure => { error.textContent = failure.message; });
  address.addEventListener("change", () => save().catch(failure => { error.textContent = failure.message; }));
  button.addEventListener("click", async () => {
    button.disabled = true;
    error.textContent = "";
    try { await api.tabs.create({ url: (await save()) + "/apps/flow" }); }
    catch (failure) { error.textContent = failure.message; }
    finally { button.disabled = false; }
  });
  const layout = () => document.body.classList.toggle("settings-open", drawer.open);
  drawer.addEventListener("toggle", layout);
  layout();
})();
