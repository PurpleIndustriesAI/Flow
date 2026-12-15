import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = process.argv[2] || fileURLToPath(new URL('..', import.meta.url));
let failures = 0;
async function check(name, test) {
  try { await test(); console.log('PASS ' + name); }
  catch (error) { failures++; console.error('FAIL ' + name + ': ' + error.message); }
}
function extract(source, name, indent = '') {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, name + ' exists');
  const asyncStart = source.slice(start - 6, start) === 'async ' ? start - 6 : start;
  const end = source.indexOf('\n' + indent + '}', start);
  assert.ok(end > start);
  return source.slice(asyncStart, end + indent.length + 2);
}
for (const [folder, worker] of [['extension', 'background.js'], ['extension-firefox', 'background-firefox.js']]) {
  const content = fs.readFileSync(path.join(root, folder, 'agent-content.js'), 'utf8').replaceAll('\r\n', '\n');
  const background = fs.readFileSync(path.join(root, folder, worker), 'utf8').replaceAll('\r\n', '\n');
  const win = { scrollX: 0, scrollY: 0, innerWidth: 1000, innerHeight: 800,
    scrollBy({left, top}) { this.scrollX += left; this.scrollY += top; } };
  let revealed = 0;
  let waited = null;
  const element = { getBoundingClientRect: () => ({}), scrollBy() {}, scrollIntoView() { revealed++; } };
  const page = vm.createContext({ window: win, targetFor: () => element,
    setTimeout: (done, ms) => { waited = ms; done(); } });
  vm.runInContext(extract(content, 'pageAction', '  '), page);
  await check(folder + ' named scrolling changes position', async () => {
    await page.pageAction('scroll', { direction: 'down' });
    assert.equal(win.scrollY, 640);
    await page.pageAction('scroll', { direction: 'left' });
    assert.equal(win.scrollX, -800);
  });
  await check(folder + ' explicit scroll distance remains supported', async () => {
    const previous = win.scrollY;
    await page.pageAction('scroll', { y: 17 });
    assert.equal(win.scrollY, previous + 17);
    await page.pageAction('scroll', { direction: 'down', y: 0 });
    assert.equal(win.scrollY, previous + 17);
  });
  await check(folder + ' invalid direction is refused', async () => {
    await assert.rejects(page.pageAction('scroll', { direction: 'diagonal' }), /invalid_request/);
  });
  await check(folder + ' target scrolling reveals the target', async () => {
    await page.pageAction('scroll', { ref: 'synthetic:1' });
    assert.equal(revealed, 1);
  });
  await check(folder + ' documented wait duration is honored and bounded', async () => {
    await page.pageAction('wait', { ms: 35 }); assert.equal(waited, 35);
    await page.pageAction('wait', { milliseconds: 40 }); assert.equal(waited, 40);
    await page.pageAction('wait', { ms: 20000 }); assert.equal(waited, 10000);
  });
  let sends = 0;
  let fault = 'The page keeping the extension port is moved into back/forward cache, so the message channel is closed.';
  const api = { tabs: { get: async () => ({url:'https://fixture.invalid/'}),
    sendMessage: async () => { sends++; throw new Error(fault); } } };
  const transport = vm.createContext({ chrome: api, browser: api,
    scriptableUrl: url => url.startsWith('https://') });
  vm.runInContext(extract(background, 'pageMessage') + '\n' + extract(background, 'agentError'), transport);
  await check(folder + ' navigation disconnect never invites action replay', async () => {
    let error;
    try { await transport.pageMessage(7, {type:'agent.page_action', action:'click'}); }
    catch (caught) { error = caught; }
    assert.equal(sends, 1);
    assert.equal(transport.agentError(error).code, 'outcome_unknown');
    assert.equal(transport.agentError(error).retryable, false);
  });
  await check(folder + ' policy denials retain their classification', async () => {
    fault = 'policy: Access expired';
    try { await transport.pageMessage(7, {type:'agent.page_action'}); assert.fail('Expected refusal'); }
    catch (error) { assert.equal(transport.agentError(error).code, 'policy'); }
    assert.equal(sends, 2);
  });
}
if (failures) process.exitCode = 1;
