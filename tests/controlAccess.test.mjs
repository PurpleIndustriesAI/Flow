import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import vm from "node:vm";

const clock = 1800000000000;
for (const [folder, worker] of [["extension", "background.js"], ["extension-firefox", "background-firefox.js"]]) {
  const policyUrl = new URL(`../${folder}/controlAccess.js`, import.meta.url);
  const context = vm.createContext({ Date, Object, Number, Error, Set });
  if (existsSync(policyUrl)) vm.runInContext(readFileSync(policyUrl, "utf8"), context);
  const policy = context.FlowControlAccess;
  const source = readFileSync(new URL(`../${folder}/${worker}`, import.meta.url), "utf8");
  const start = source.indexOf("async function handleAgentToolRequest");
  const end = source.slice(start).search(/\r?\n\}\r?\n/);
  const body = source.slice(start, start + end) + "\n}";
  async function run(settings) {
    const sent = [];
    let executed = 0;
    const handle = new Function("getSettings", "ensureAgentExecutor", "control", "agentError", "FlowControlAccess", body + "; return handleAgentToolRequest;")(
      async () => settings,
      async () => ({ execute: async () => { executed++; return { verified: true }; } }),
      { sendAgentResult: result => sent.push(result) },
      error => ({ code: "policy", message: error.message }),
      policy);
    await handle({ run_id: "test", action_id: "expired" });
    return { executed, result: sent[0] };
  }
  const expired = await run({ crewControlAllowed: true, crewControlDuration: "3", crewControlGrantedAt: 1, crewControlExpiresAt: 10800001 });
  assert.equal(expired.executed, 0, `${folder}: an expired grant must not execute a command`);
  assert.equal(expired.result.error.code, "policy");
  assert.ok(policy, "Access policy must be available");

  for (const duration of ["3", "6", "12"]) {
    const grant = policy.createGrant(duration, clock);
    assert.equal(grant.crewControlExpiresAt, clock + Number(duration) * 3600000);
    policy.assertAllowed(grant, clock);
    policy.assertAllowed(JSON.parse(JSON.stringify(grant)), grant.crewControlExpiresAt - 1);
    assert.throws(() => policy.assertAllowed(grant, grant.crewControlExpiresAt), /expired/);
    assert.throws(() => policy.assertAllowed(grant, clock - 1), /invalid/);
    assert.throws(() => policy.assertAllowed({ ...grant, crewControlExpiresAt: clock + 999 }, clock), /invalid/);
  }
  policy.assertAllowed(policy.createGrant("permanent", clock), clock + 100000000000);
  policy.assertAllowed({ crewControlAllowed: true }, clock);
  for (const field of ['crewControlDuration', 'crewControlGrantedAt', 'crewControlExpiresAt']) {
    assert.throws(() => policy.assertAllowed({ crewControlAllowed: true, [field]: null }, clock), /invalid/);
  }
  assert.throws(() => policy.assertAllowed(policy.createGrant("off", clock), clock), /off/);
  for (const value of ["24", 3, "", null]) assert.throws(() => policy.createGrant(value, clock), /duration/);
  for (const value of [undefined, false, "true", 1]) assert.throws(() => policy.assertAllowed({ crewControlAllowed: value }, clock));
  assert.throws(() => policy.assertAllowed({ crewControlAllowed: true, crewControlDuration: "3" }, clock), /invalid/);
  assert.throws(() => policy.assertAllowed({ crewControlAllowed: true, crewControlDuration: "unknown" }, clock), /invalid/);

  const runtime = { id: "owned", getURL: file => `chrome-extension://owned/${file}` };
  policy.assertOwner({ id: "owned", url: runtime.getURL("popup.html") }, runtime);
  for (const sender of [{}, { id: "owned", url: "https://example.com/" }, { id: "foreign", url: runtime.getURL("popup.html") }]) {
    assert.throws(() => policy.assertOwner(sender, runtime), /popup/);
  }
  policy.assertSettingsPatch({ sessionName: "Unrelated setting" });
  for (const field of policy.fields) assert.throws(() => policy.assertSettingsPatch({ [field]: true }), /access controls/);
  for (const fn of ["observeAgentTab", "executeAgentTool"]) {
    const segment = source.slice(source.indexOf(`async function ${fn}`));
    assert.match(segment.split("\n").slice(0, 4).join("\n"), /FlowControlAccess.assertAllowed/, `${fn} must recheck access at dispatch`);
  }
  console.log(`PASS ${folder}: timed expiry, permanent access, revoke, persisted grants, invalid data, sender and dispatch guards`);
}
assert.equal(readFileSync(new URL("../extension/controlAccess.js", import.meta.url), "utf8"), readFileSync(new URL("../extension-firefox/controlAccess.js", import.meta.url), "utf8"));
