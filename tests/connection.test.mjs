import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const source = process.argv[2] || fileURLToPath(new URL('..', import.meta.url));
let passed = 0;
for (const [folder, name] of [['extension', 'background.js'], ['extension-firefox', 'background-firefox.js']]) {
  const text = fs.readFileSync(path.join(source, folder, name), 'utf8');
  const begin = text.indexOf('async function ensureControl()');
  const end = text.indexOf('\nensureControl().catch', begin);
  assert.ok(begin > 0 && end > begin);
  const body = text.slice(begin, end);
  function harness() {
    const created = [];
    const settings = {bridgeUrl:'ws://127.0.0.1:32146/ws', bridgeToken:'synthetic initial token'};
    class LocalBridge {
      constructor(url, token) { this.url=url; this.token=token; this.closed=false; created.push(this); }
      close() { this.closed=true; }
      async connect() {}
      async waitForReady() { return null; }
    }
    const initial = new LocalBridge(settings.bridgeUrl, settings.bridgeToken);
    const api={runtime:{id:'fixture'},storage:{local:{set:async patch=>Object.assign(settings,patch)}}};
    const context = vm.createContext({control:initial, controlRevision:0, LocalBridge, ListeriaLocalBridge:LocalBridge, getSettings:async()=>({...settings}),
      getClientId:async()=>'synthetic', chrome:api, browser:api,
      CHROMIUM_BROWSER:'fixture', FIREFOX_BROWSER:'fixture', handleAuthFailure(){}, noteReconnectAttempt(){},
      FlowControlAccess:{assertSettingsPatch(patch){ assert.ok(patch && typeof patch === 'object'); }}});
    vm.runInContext(body, context);
    return {context,initial,created,settings};
  }
  {
    const h=harness(); await h.context.ensureControl();
    assert.equal(h.created.length,1); assert.equal(h.initial.closed,false); passed++;
  }
  {
    const h=harness(); h.settings.bridgeUrl='ws://127.0.0.1:32146/changed';
    await h.context.ensureControl();
    assert.equal(h.initial.closed,true,folder+': changed address must close the old socket');
    assert.equal(h.created.length,2); assert.equal(h.context.control.url,h.settings.bridgeUrl); passed++;
  }
  {
    const h=harness(); h.settings.bridgeToken=''; await h.context.ensureControl();
    assert.equal(h.initial.closed,true,folder+': clearing pairing token must disconnect');
    assert.equal(h.context.control,null); assert.equal(h.created.length,1); passed++;
  }
  {
    const h=harness(); h.settings.bridgeToken='synthetic replacement token'; await h.context.ensureControl();
    assert.equal(h.initial.closed,true); assert.equal(h.created.length,2); passed++;
  }
  {
    const h=harness();
    const label=folder==='extension'?'case "settings.set":':'case "settings.save":';
    const begin=text.indexOf(label);
    const tail=text.slice(begin+label.length);
    const next=tail.search(/\b(?:case\s+"|default:)/);
    const end=begin+label.length+next;
    assert.ok(begin>0 && end>begin);
    vm.runInContext('async function applySettings(message){'+text.slice(begin+label.length,end)+'}',h.context);
    await h.context.applySettings({settings:{bridgeUrl:'ws://127.0.0.1:32146/changed'}});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(h.initial.closed,true,folder+': saving the address must reconcile the connection');
    assert.equal(h.created.length,2); passed++;
  }
  {
    const h=harness(); h.context.control=null;
    let release;
    h.context.getClientId=()=>new Promise(resolve=>{ release=resolve; });
    const starting=h.context.ensureControl();
    await new Promise(resolve=>setImmediate(resolve));
    h.settings.bridgeToken='';
    await h.context.ensureControl();
    release('synthetic'); await starting;
    assert.equal(h.context.control,null,folder+': stale startup must not reconnect after token removal'); passed++;
  }
}
console.log(JSON.stringify({connection_checks:passed,result:'passed',real_credentials_used:false}));
