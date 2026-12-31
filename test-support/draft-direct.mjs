// Run the exact chosen distribution's direct script runtime in a fresh
// process. There is no MCP child in the direct-adapter case.
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {draftSpec} from './draft-site.mjs';
const [packageRoot,url,expected]=process.argv.slice(2);
assert.equal(new URL(url).hostname,'127.0.0.1');
assert.equal(process.env.RAW_BROWSER_EXTERNAL_BRIDGE,'1');
const {runBrowserScript,closeBrowser}=await import(pathToFileURL(join(packageRoot,'dist/browser.js')).href);
try {
  const spec={...draftSpec(url),activation:'element'};
  const result=await runBrowserScript([
    'if(await page.url()!=='+JSON.stringify(url)+')throw Error("wrong selection");',
    'const title=await page.title();',
    'try {',
    ' const bound=await page.managedDraft('+JSON.stringify({version:1,step:'bind',spec})+');',
    ' const step=step=>page.managedDraft({version:1,step,contextId:bound.contextId});',
    ' const prepared=await step("prepare"); const saved=await step("commit"); const released=await step("release");',
    ' await page.eval("fixture.flush()");',
    ' return [title,prepared.control,saved.outcome,saved.verification.level,released.cleanup,released.control];',
    '} catch(error) { return [title,error.code??error.message]; }',
  ].join('\n'),{timeoutMs:12000});
  assert.match(result.text,/^returned: /,result.text);
  const value=JSON.parse(result.text.slice('returned: '.length));
  assert.deepEqual(value,expected==='supported' ? ['入库草稿 731','ready','confirmed_applied','E3','confirmed','released'] :
    ['入库草稿 731','CAPABILITY_UNSUPPORTED']);
  console.log(JSON.stringify(value));
} finally { await closeBrowser(); }
