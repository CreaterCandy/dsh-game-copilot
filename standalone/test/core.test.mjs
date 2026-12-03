import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, validateConfig, deepMerge } from '../src/config.mjs';
import { ConfigStore } from '../src/config-store.mjs';
import { StateStore } from '../src/state.mjs';
import { SecretStore } from '../src/secrets.mjs';
import { redact } from '../src/log.mjs';
import { LlmClient, LlmError } from '../src/llm.mjs';
import { AutoSpeaker } from '../src/auto.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gpc-test-'));
test('配置深合并与校验', () => {
  assert.equal(validateConfig(DEFAULTS).ok, true);
  const c = deepMerge(DEFAULTS, { api: { model: 'x' }, auto: { games: ['a.exe'] } });
  assert.equal(c.api.model, 'x'); assert.equal(c.api.timeoutSec, 60);
  assert.equal(validateConfig({ auto: { intervalSec: 1 } }).ok, false);
  assert.equal(validateConfig({ voice: { rate: 1.3 } }).ok, false);
});
test('配置原子保存、备份和损坏恢复', () => {
  const dir=tmp(), file=path.join(dir,'config.json');
  const store=new ConfigStore(file); let c=structuredClone(DEFAULTS); c.api.model='one'; store.save(c); c.api.model='two'; store.save(c);
  assert.equal(JSON.parse(fs.readFileSync(file)).api.model,'two');
  assert.equal(JSON.parse(fs.readFileSync(file+'.bak')).api.model,'one');
  fs.writeFileSync(file,'{broken'); fs.writeFileSync(file+'.bak','also broken');
  const recovered=new ConfigStore(file).load(); assert.equal(recovered.config.api.model,DEFAULTS.api.model); assert.ok(recovered.warnings.length>=2);
});
test('自动额度落盘且重启后不重置', () => {
  const file=path.join(tmp(),'state.json'); let s=new StateStore(file); s.load();
  assert.equal(s.reserveAutoQuota(1).ok,true); assert.equal(s.reserveAutoQuota(1).ok,false);
  s=new StateStore(file); s.load(); assert.equal(s.reserveAutoQuota(1).ok,false);
  s.state.lastClockWall=Date.now()+60000; s.checkClock(); assert.equal(s.state.clockRollback,true); assert.equal(s.reserveAutoQuota(10).ok,false);
});
test('密钥加解密与日志脱敏', () => {
  const store=new SecretStore({isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from('enc:'+s),decryptString:b=>b.toString().replace(/^enc:/,'')});
  store.init(store.safeStorage); const enc=store.encrypt('secret'); assert.equal(store.decrypt(enc),'secret'); assert.ok(!enc.includes('secret'));
  assert.ok(!JSON.stringify(redact({apiKey:'secret',Authorization:'Bearer x',message:'ok'})).includes('secret'));
});
test('模型请求格式、重试与空响应错误', async () => {
  let calls=0, body;
  globalThis.fetch=async(_url,opt)=>{calls++;body=JSON.parse(opt.body);return new Response(JSON.stringify({choices:[{message:{content:'你好'}}]}),{status:200});};
  const llm=new LlmClient({getConfig:()=>DEFAULTS,getApiKey:()=> 'k'});
  const r=await llm.chat({messages:[{role:'user',content:'hi'}],image:{dataUrl:'data:image/jpeg;base64,x',bytes:10}});
  assert.equal(r.text,'你好'); assert.equal(calls,1); assert.equal(body.messages.at(-1).content[1].type,'image_url');
  globalThis.fetch=async()=>new Response(JSON.stringify({choices:[]}),{status:200});
  await assert.rejects(()=>llm.chat({messages:[]}),e=>e instanceof LlmError&&e.code==='invalid_response');
});
test('自动发言隐私门禁', async () => {
  const cfg=structuredClone(DEFAULTS); cfg.auto.consent=true; cfg.auto.games=['game.exe'];
  const state={state:{autoPausedUntil:0,clockRollback:false},patch(){}};
  const capture={meta:async()=>({processName:'game.exe',idleMs:10000,inputLikely:false,inputDetectionAvailable:true,isOwnProcess:false,minimized:false})};
  const auto=new AutoSpeaker({getConfig:()=>cfg,getState:()=>state,capture,ask:{current:null,submit:async()=>{}},apiReady:()=>true});
  const meta=await capture.meta(); assert.equal(auto.canRun(meta),null);
  cfg.auto.consent=false; assert.match(auto.canRun(meta),/隐私/);
  cfg.auto.consent=true; cfg.auto.games=[]; assert.match(auto.canRun(meta),/为空/);
});
