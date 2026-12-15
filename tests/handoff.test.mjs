import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const root=process.argv[2] || fileURLToPath(new URL('..', import.meta.url));
for(const folder of ['extension','extension-firefox']) {
  const html=fs.readFileSync(path.join(root,folder,'sidecar.html'),'utf8');
  assert.ok(!html.includes('agent-provider') && !html.includes('compatible-key'));
  assert.ok(html.includes('href="popup.html"') && html.includes('src="sidecar.js"'));
  const redirects=[];
  const api={runtime:{getURL:name=>'chrome-extension://fixture/'+name}};
  const context={location:{replace:value=>redirects.push(value)},chrome:api};
  if(folder==='extension-firefox') context.browser=api;
  vm.runInNewContext(fs.readFileSync(path.join(root,folder,'sidecar.js'),'utf8'),context);
  assert.deepEqual(redirects,['chrome-extension://fixture/popup.html']);
  const manifest=JSON.parse(fs.readFileSync(path.join(root,folder,'manifest.json')));
  const baseline=JSON.parse(fs.readFileSync(path.join(fileURLToPath(new URL('..', import.meta.url)),folder,'manifest.json')));
  for(const key of ['permissions','host_permissions','content_security_policy']) assert.deepEqual(manifest[key],baseline[key]);
  assert.ok(fs.readFileSync(path.join(root,folder,'popup.html'),'utf8').includes('id="extensionVersion"'));
}
console.log(JSON.stringify({shared_popout_handoff:'passed',permission_expansion:false,browsers:2}));
