import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
for (const folder of ['extension', 'extension-firefox']) {
  const html = readFileSync(new URL(`../${folder}/popup.html`, import.meta.url), 'utf8');
  assert.ok(!html.includes('id="agent-provider"'), 'Retired fixed provider menu must be removed');
  assert.ok(html.includes('id="crewChatOpen"'), 'Native Crew chat must be reachable');
  assert.ok(!html.includes('src="popup-agent-chat.js"'), 'Retired settings messages must not be sent');
  for (const duration of ['3', '6', '12', 'permanent']) assert.ok(html.includes(`value="${duration}"`));
}
console.log('PASS popup: requested durations and native Crew chat entry replace retired provider controls');
