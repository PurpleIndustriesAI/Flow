import assert from 'node:assert/strict';
import { openFlowChat, FLOW_SLOT, FLOW_PROJECT } from '../crewApp/ui/crewChatHelpers.mjs';

let calls = [];
const api = {
  get: async () => [],
  post: async (path, body) => {
    calls.push([path, body]);
    return path.endsWith('/project') ? { ok: true, project: body.project } : { key: FLOW_SLOT };
  },
};
assert.equal(await openFlowChat(api), FLOW_SLOT);
assert.equal(calls.length, 2);
assert.equal(calls[1][1].project, FLOW_PROJECT);
calls = [];
api.get = async () => [{ key: FLOW_SLOT, project: FLOW_PROJECT, agent: 'ownerChosenProvider', running: true, messages: 9 }];
assert.equal(await openFlowChat(api), FLOW_SLOT);
assert.equal(calls.length, 0, 'Opening an existing chat must preserve its provider and project');
api.get = async () => [{ key: FLOW_SLOT, project: 'C:\\Elsewhere', running: true }];
await assert.rejects(openFlowChat(api), /Review the existing/);
api.get = async () => ({ error: 'denied' });
await assert.rejects(openFlowChat(api), /conversation list/);
api.get = async () => [];
api.post = async () => ({ key: 'wrong' });
await assert.rejects(openFlowChat(api), /did not confirm/);
console.log('PASS native Crew chat: existing provider preserved, project binding verified, invalid responses refused');
