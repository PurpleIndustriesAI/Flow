import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

for (const [folder, worker] of [['extension', 'background.js'], ['extension-firefox', 'background-firefox.js']]) {
  const policyContext = vm.createContext({ Date, Object, Number, Error, Set, URL });
  vm.runInContext(readFileSync(new URL(`../${folder}/controlAccess.js`, import.meta.url), 'utf8'), policyContext);
  const source = readFileSync(new URL(`../${folder}/${worker}`, import.meta.url), 'utf8');
  const start = source.indexOf('async function executeAgentTool');
  const end = source.slice(start).search(/\r?\n\}\r?\n/);
  const body = source.slice(start, start + end) + '\n}';
  let calls = [];
  let active = 8;
  const api = {
    tabs: {
      create: async value => { calls.push(value); return { id: 7 }; },
      update: async (id, value) => { calls.push(value); return { id }; },
      get: async () => ({ id: 7, windowId: 3 }),
      query: async () => [{ id: active }],
      captureVisibleTab: async () => { calls.push('capture'); return 'fixture image'; },
    },
    windows: { create: async value => { calls.push(value); return { id: 3 }; } },
    downloads: { download: async value => { calls.push(value); return 5; } },
  };
  const run = new Function('FlowControlAccess', 'getSettings', 'originTabForRun', 'chrome', 'browser', 'rememberAgentRun', 'waitForTab', 'URL', body + '; return executeAgentTool;')(
    policyContext.FlowControlAccess, async () => ({ crewControlAllowed: true }), async () => 7,
    api, api, async () => {}, async () => ({}), URL);
  for (const tool of ['navigate', 'tab_open', 'window_open', 'download']) {
    for (const url of ['file:///private.txt', 'chrome://settings', 'chrome-extension://owned/popup.html', 'javascript:void(0)', 'data:text/plain,example']) {
      calls = [];
      await assert.rejects(run({ tool, run_id: 'fixture', arguments: { url } }), /policy:/, `${folder} ${tool} must reject unsupported schemes`);
      assert.equal(calls.length, 0);
    }
    calls = [];
    await run({ tool, run_id: 'fixture', arguments: { url: 'https://example.com/' } });
    assert.equal(calls.length, 1);
    if (tool === 'window_open') assert.equal(calls[0].focused, false);
    const embedded = new URL('https://example.com/');
    embedded.username = 'fixture';
    embedded.password = 'fixture';
    await assert.rejects(run({ tool, run_id: 'fixture', arguments: { url: embedded.href } }), /policy:/);
  }
  for (const tool of ['tab_open', 'window_open']) {
    await run({ tool, run_id: 'fixture', arguments: {} });
  }
  calls = [];
  await assert.rejects(run({ tool: 'screenshot', run_id: 'fixture', arguments: {} }), /active tab/);
  assert.equal(calls.length, 0, 'Another active tab must never be captured');
  active = 7;
  await run({ tool: 'screenshot', run_id: 'fixture', arguments: {} });
  assert.deepEqual(calls, ['capture']);
  api.tabs.captureVisibleTab = async () => { active = 8; return 'unverified fixture image'; };
  await assert.rejects(run({ tool: 'screenshot', run_id: 'fixture', arguments: {} }), /active tab/);
  console.log(`PASS ${folder}: URL schemes, embedded credentials, blank tabs, screenshot target checks`);
}
