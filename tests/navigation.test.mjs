import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = process.argv[2] || fileURLToPath(new URL('..', import.meta.url));
let failures = 0;
function extract(source, name) {
  const start = source.indexOf('async function ' + name + '(');
  assert.ok(start >= 0, name + ' exists');
  const end = source.indexOf('\n}', start);
  return source.slice(start, end + 2);
}
for (const [folder, worker] of [['extension', 'background.js'], ['extension-firefox', 'background-firefox.js']]) {
  const source = fs.readFileSync(path.join(root, folder, worker), 'utf8').replaceAll('\r\n', '\n');
  let executions = 0;
  let observations = 0;
  let allowed = true;
  let tab = { id: 7, url: 'chrome://newtab/', title: 'New Tab' };
  const api = { runtime: { id:'fixture' }, tabs:{ get:async () => { if (!tab) throw Error('No tab'); return tab; } } };
  const context = vm.createContext({ chrome:api, browser:api, agentExecutor:null, setTimeout, clearTimeout,
    getClientId:async () => 'fixture', originTabs:new Map(), observedGenerations:new Map(),
    getSettings:async () => ({}), FlowControlAccess:{ assertAllowed() { if(!allowed) throw Error('policy: Access expired'); } },
    originTabForRun:async () => 7,
    observeAgentTab:async () => { observations++; throw Error('policy: Page scripting refused'); },
    executeAgentTool:async request => {
      executions++;
      if(request.tool === 'tab_close') tab = null;
      else tab = { id:8, url:request.arguments.url, title:'Task page' };
      return {dispatched:true,target:8,result:{id:8}};
    },
  });
  vm.runInContext(fs.readFileSync(path.join(root, folder, 'agent-core.js'),'utf8'), context);
  if (source.includes('async function observeAgentRequest(')) vm.runInContext(extract(source,'observeAgentRequest'), context);
  vm.runInContext(extract(source,'ensureAgentExecutor'), context);
  const executor = await context.ensureAgentExecutor();
  const request = (tool, id, args = {}) => ({protocol_version:2,run_id:'fixture',action_id:id,tool,arguments:args,
    scope:{kind:'extension_browser',client_id:'fixture',runtime_id:'fixture'}});
  for (const [name, test] of [
    ['new tab from a restricted source needs no page scripting', async () => {
      const result = await executor.execute(request('tab_open','open',{url:'https://fixture.invalid/'}));
      assert.equal(result.verified,true); assert.equal(result.after.url,'https://fixture.invalid/');
      assert.equal(executions,1); assert.equal(observations,0);
    }],
    ['page tools retain their restriction', async () => {
      const previous = executions;
      await assert.rejects(executor.execute(request('observe','read')),/Page scripting refused/);
      assert.equal(executions,previous);
    }],
    ['expired access prevents browser management', async () => {
      allowed = false;
      const previous = executions;
      await assert.rejects(executor.execute(request('tab_open','denied',{url:'https://fixture.invalid/'})),/Access expired/);
      assert.equal(executions,previous);
      allowed = true;
    }],
    ['closing a task tab does not require reading a closed page', async () => {
      const result = await executor.execute(request('tab_close','close',{id:8}));
      assert.equal(result.verified,true); assert.equal(result.after.url,'');
    }],
  ]) {
    try { await test(); console.log('PASS ' + folder + ': ' + name); }
    catch(error) { failures++; console.error('FAIL ' + folder + ': ' + name + ': ' + error.message); }
  }
}
if(failures) process.exitCode = 1;
