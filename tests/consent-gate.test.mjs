// Runs handleAgentToolRequest from each browser build with stubs: off must refuse, on must execute.
import { readFileSync } from "node:fs";
import assert from "node:assert";
import vm from "node:vm";
const policyContext = vm.createContext({ Date, Object, Number, Error, Set });
vm.runInContext(readFileSync(new URL("../extension/controlAccess.js", import.meta.url), "utf8"), policyContext);
for (const file of ["../extension/background.js", "../extension-firefox/background-firefox.js"]) {
  const src = readFileSync(new URL(file, import.meta.url), "utf8");
  const start = src.indexOf("async function handleAgentToolRequest");
  assert.ok(start >= 0, `${file}: handleAgentToolRequest missing`);
  const end = src.slice(start).search(/\r?\n\}\r?\n/);
  assert.ok(end > 0, `${file}: handleAgentToolRequest end not found`);
  const body = src.slice(start, start + end) + "\n}";
  async function run(allowed) {
    const sent = [];
    let executed = 0;
    const fn = new Function("getSettings", "ensureAgentExecutor", "control", "agentError", "FlowControlAccess",
      body + "; return handleAgentToolRequest;")(
      async () => ({ crewControlAllowed: allowed }),
      async () => ({ execute: async () => { executed++; return { verified: true }; } }),
      { sendAgentResult: (r) => sent.push(r) },
      (e) => ({ code: "policy", message: String(e.message) }), policyContext.FlowControlAccess);
    await fn({ run_id: "r", action_id: "a" });
    return { sent: sent[0], executed };
  }
  const off = await run(false);
  assert.strictEqual(off.executed, 0);
  assert.match(off.sent.error.message, /Crew control is off/);
  const on = await run(true);
  assert.strictEqual(on.executed, 1);
  assert.strictEqual(on.sent.error, null);
  console.log(`PASS consent gate (${file}): off refuses without executing, on executes`);
}
