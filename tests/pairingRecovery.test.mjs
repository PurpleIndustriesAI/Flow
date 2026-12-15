import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = process.argv[2] || fileURLToPath(new URL('..', import.meta.url));
function extract(source, name) {
  const start = source.indexOf('async function ' + name + '(');
  const end = source.slice(start).search(/\r?\n\}\r?\n/);
  assert.ok(start >= 0 && end > 0);
  return source.slice(start, start + end) + '\n}';
}
for (const [folder, worker] of [['extension', 'background.js'], ['extension-firefox', 'background-firefox.js']]) {
  const source = fs.readFileSync(path.join(root, folder, worker), 'utf8');
  let requested = 0;
  let saved = 0;
  let release;
  const pairing = vm.createContext({
    pairingInFlight: null,
    getSettings: async () => ({ bridgeUrl: 'ws://fixture.invalid/ws' }),
    getClientId: async () => 'fixture',
    requestPairing: () => { requested++; return new Promise(resolve => { release = resolve; }); },
    chrome: { storage: { local: { set: async () => { saved++; } } } },
    browser: { storage: { local: { set: async () => { saved++; } } } },
    ensureControl: async () => {}, diag: {}, Date,
  });
  pairing.ListeriaRequestPairing = pairing.requestPairing;
  vm.runInContext(extract(source, 'pairWithDesktop'), pairing);
  const first = pairing.pairWithDesktop();
  const second = pairing.pairWithDesktop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requested, 1, folder + ': concurrent popup and startup requests must share one pairing');
  release('synthetic approval');
  await Promise.all([first, second]);
  assert.equal(saved, 1);
  pairing.requestPairing = pairing.ListeriaRequestPairing = () => new Promise(resolve => { release = resolve; });
  const movingAddress = pairing.pairWithDesktop();
  await new Promise(resolve => setImmediate(resolve));
  pairing.getSettings = async () => ({ bridgeUrl: 'ws://fixture.invalid/changed' });
  release('synthetic stale approval');
  await assert.rejects(movingAddress, /address changed/);
  assert.equal(saved, 1, 'Do not save an approval for a different bridge address');
  pairing.requestPairing = pairing.ListeriaRequestPairing = async () => { throw new Error('denied'); };
  await assert.rejects(pairing.pairWithDesktop(), /denied/);
  assert.equal(pairing.pairingInFlight, null);

  let sends = 0;
  let injected = 0;
  let tabUrl = 'https://example.com/';
  let frameUrl = tabUrl;
  let failure = 'Could not establish connection. Receiving end does not exist.';
  const api = {
    tabs: {
      get: async () => ({ url: tabUrl }),
      sendMessage: async () => { sends++; if (sends === 1) throw new Error(failure); return { generation: 'fresh' }; },
      executeScript: async () => { injected++; },
    },
    webNavigation: { getFrame: async () => ({ url: frameUrl }) },
    scripting: { executeScript: async () => { injected++; } },
  };
  const page = vm.createContext({
    chrome: api, browser: api, Error,
    scriptableUrl: url => url.startsWith('https://'),
    getSettings: async () => ({}), FlowControlAccess: { assertAllowed() {} },
  });
  vm.runInContext(extract(source, 'pageMessage'), page);
  assert.equal((await page.pageMessage(7, { type: 'agent.observe' })).generation, 'fresh');
  assert.equal(sends, 2);
  assert.ok(injected > 0);
  sends = injected = 0;
  await assert.rejects(page.pageMessage(7, { type: 'agent.page_action' }), /Receiving end/);
  assert.equal(injected, 0, 'Do not replay an action');
  sends = injected = 0;
  tabUrl = 'chrome://settings';
  await assert.rejects(page.pageMessage(7, { type: 'agent.observe' }), /policy:/);
  assert.equal(sends + injected, 0);
  tabUrl = 'https://example.com/'; frameUrl = 'chrome://settings';
  await assert.rejects(page.pageMessage(7, { type: 'agent.observe' }), /policy:/);
  assert.equal(injected, 0);
  sends = injected = 0; frameUrl = tabUrl; failure = 'Access denied by policy';
  await assert.rejects(page.pageMessage(7, { type: 'agent.observe' }), /Access denied/);
  assert.equal(injected, 0, 'A denial must not trigger injection');
  sends = injected = 0; failure = 'Receiving end does not exist.';
  page.FlowControlAccess.assertAllowed = () => { throw new Error('policy: Access expired'); };
  await assert.rejects(page.pageMessage(7, { type: 'agent.observe' }), /Access expired/);
  assert.equal(injected, 0);
  page.FlowControlAccess.assertAllowed = () => {};
  api.tabs.sendMessage = async () => { sends++; throw new Error('Receiving end does not exist.'); };
  sends = injected = 0;
  await assert.rejects(page.pageMessage(7, { type: 'agent.observe' }), /Receiving end/);
  assert.equal(sends, 2, 'Listener recovery must stop after one retry');
  console.log(`PASS ${folder}: pairing coalescing, denial cleanup, missing listener recovery, no action replay, page restrictions`);
}
