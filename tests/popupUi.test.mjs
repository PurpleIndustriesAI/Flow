import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const browser = await chromium.launch({ headless: true, ...(process.env.FLOW_TEST_BROWSER ? { executablePath: process.env.FLOW_TEST_BROWSER } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
  await page.route('**/*', route => route.abort());
  for (const folder of ['extension', 'extension-firefox']) {
    const source = name => readFileSync(new URL(`../${folder}/${name}`, import.meta.url), 'utf8');
    const html = source('popup.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link\b[^>]*>/g, '');
    await page.setContent(html);
    await page.addStyleTag({ content: source('popup.css') + '\n' + source('popup-agent-chat.css') });
    await page.evaluate(() => {
      window.fixtureState = {};
      window.fixtureMessages = [];
      window.fixtureTabs = [];
      const listeners = new Set();
      window.chrome = {
        storage: {
          local: {
            get: async defaults => ({ ...defaults, ...window.fixtureState }),
            set: async values => { Object.assign(window.fixtureState, values); listeners.forEach(fn => fn(values, 'local')); },
          },
          onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) },
        },
        runtime: { sendMessage: async message => {
          window.fixtureMessages.push(message);
          const grant = window.FlowControlAccess.createGrant(message.duration);
          await window.chrome.storage.local.set(grant);
          return { ok: true, result: grant };
        } },
        tabs: { create: async value => { window.fixtureTabs.push(value); return value; } },
      };
    });
    for (const script of ['controlAccess.js', 'controlAccessUi.js', 'crewChatUi.js']) await page.addScriptTag({ content: source(script) });
    await page.locator('#settings > summary').click();
    assert.equal(await page.evaluate(() => window.fixtureMessages.length), 0, 'Opening the popup must not grant access');
    await page.locator('#crewControlDuration').selectOption('6');
    assert.equal(await page.evaluate(() => window.fixtureMessages.length), 0, 'Selecting a duration must not grant access');
    await page.locator('#crewControlGrant').click();
    await page.getByText(/^Access expires /).waitFor();
    assert.equal(await page.evaluate(() => window.fixtureState.crewControlExpiresAt - window.fixtureState.crewControlGrantedAt), 21600000);
    await page.locator('#crewControlRevoke').click();
    await page.getByText(/^Crew control is off/).waitFor();
    assert.equal(await page.evaluate(() => window.fixtureState.crewControlAllowed), false);
    await page.locator('#crewControlDuration').selectOption('permanent');
    await page.locator('#crewControlGrant').click();
    await page.getByText('Permanent access is on. You can revoke it at any time.').waitFor();
    assert.equal(await page.evaluate(() => window.fixtureState.crewControlExpiresAt), 0);
    await page.locator('#crewChatOpen').click();
    assert.equal(await page.evaluate(() => window.fixtureTabs[0].url), 'http://127.0.0.1:5486/apps/flow');
    await page.locator('#crewChatAddress').fill('https://example.com');
    await page.locator('#crewChatOpen').click();
    assert.equal(await page.evaluate(() => window.fixtureTabs.length), 1, 'Remote addresses must not receive local navigation');
    await page.locator('#crewChatAddress').fill('http://127.0.0.1:5486');
    await page.locator('#crewControlDuration').selectOption('3');
    await page.locator('#crewControlRevoke').click();
    await page.evaluate(() => { document.getElementById('error').textContent = ''; });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Popup must not overflow horizontally');
    if (folder === 'extension') await page.screenshot({ path: fileURLToPath(new URL('../../FlowAccessPreview.png', import.meta.url)), fullPage: true });
    console.log(`PASS ${folder} popup: explicit grants, revoke, permanent, native chat entry, local address guard, layout`);
  }
} finally {
  await browser.close();
}
