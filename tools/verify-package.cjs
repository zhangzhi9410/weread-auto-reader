'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const dir=path.resolve(__dirname,'../weread-auto-reader');
const manifest=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8'));
assert.equal(manifest.manifest_version,3);
assert.equal(manifest.version,'1.1.0');
assert.equal(manifest.minimum_chrome_version,'116');
assert.deepEqual(manifest.permissions,['storage','offscreen','alarms']);
assert.deepEqual(manifest.host_permissions,['https://weread.qq.com/*']);
assert.deepEqual(manifest.content_scripts[0].matches,['https://weread.qq.com/*']);
assert.equal(manifest.background.service_worker,'background.js');
const files=[...manifest.content_scripts[0].js,manifest.background.service_worker,manifest.action.default_popup,...new Set(Object.values(manifest.icons)), 'popup.css','popup.js','README.md','offscreen.html','offscreen.js','heartbeat-worker.js'];
for(const file of files)assert.ok(fs.statSync(path.join(dir,file)).isFile(),file);
for(const file of files.filter(file=>file.endsWith('.js')))new vm.Script(fs.readFileSync(path.join(dir,file),'utf8'),{filename:file});
for(const file of new Set(Object.values(manifest.icons))){
 const bytes=fs.readFileSync(path.join(dir,file));
 assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
}
assert.ok(fs.readFileSync(path.join(dir,'offscreen.html'),'utf8').includes('src="offscreen.js"'));
assert.deepEqual(fs.readdirSync(dir).sort(),['README.md','core.js','icons','manifest.json','popup.css','popup.html','popup.js','reader.js','background.js','offscreen.html','offscreen.js','heartbeat-worker.js'].sort());
console.log(`Release ${manifest.version} verified: MV3, narrow host access, ${files.length} required files, valid JavaScript and PNG icons.`);
