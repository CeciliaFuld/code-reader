import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const require=createRequire(path.join(root,'extension/package.json'));
const WebSocket=require('ws');
const testBase=path.join(root,'.tools','integration-tests');
await fs.mkdir(testBase,{recursive:true});
const tmp=await fs.mkdtemp(path.join(testBase,'run-'));
const sample=path.join(tmp,'project');const data=path.join(tmp,'data');const marker=path.join(tmp,'calls');
await fs.mkdir(sample);await fs.writeFile(path.join(sample,'README.md'),'# Demo\nDistance helpers.\n');
const snapshot='import math\n\ndef distance(p, a, b):\n    if a == b:\n        return math.dist(p, a)\n    return 0\n';
await fs.writeFile(path.join(sample,'sample.py'),snapshot);
const binary=process.env.CODE_READER_BACKEND||path.join(root,'target/debug/code-reader-backend.exe');
let child;let ws;let stderr='';const metrics={};
async function boot(){
  child=spawn(binary,['--data-dir',data],{stdio:['pipe','pipe','pipe'],windowsHide:true,env:{...process.env,CODE_READER_FAKE_MARKER:marker}});
  child.stderr.on('data',b=>stderr+=b.toString());
  const handshake=await new Promise((resolve,reject)=>{
    let text='';const timer=setTimeout(()=>reject(new Error('handshake timeout: '+stderr)),10000);
    child.once('exit',()=>{clearTimeout(timer);reject(new Error('backend exited: '+stderr));});
    child.stdout.on('data',b=>{text+=b.toString();if(text.includes('\n')){clearTimeout(timer);resolve(JSON.parse(text.split('\n')[0]));}});
  });
  const base=`http://127.0.0.1:${handshake.port}`;
  assert.equal((await fetch(base+'/pair',{method:'POST'})).status,401);
  assert.equal((await fetch(base+'/pair',{method:'POST',headers:{authorization:`Bearer ${handshake.token}`,origin:'https://example.com'}})).status,401);
  const paired=await fetch(base+'/pair',{method:'POST',headers:{authorization:`Bearer ${handshake.token}`}});
  assert.equal(paired.status,200);const {sessionToken}=await paired.json();
  assert.equal((await fetch(base+'/pair',{method:'POST',headers:{authorization:`Bearer ${handshake.token}`}})).status,401);
  ws=new WebSocket(`ws://127.0.0.1:${handshake.port}/ws`,{headers:{authorization:`Bearer ${sessionToken}`}});
  await once(ws,'open');
  ws.on('message',raw=>{const item=JSON.parse(raw.toString());events.push(item);for(const notify of listeners)notify();});
}
let events=[];const listeners=new Set();const methods=new Map();
function rpc(method,params={},id=randomUUID()){methods.set(id,method);ws.send(JSON.stringify({id,method,params}));return id;}
function wait(id,type,timeout=15000){return new Promise((resolve,reject)=>{
  const check=()=>{const found=events.find(e=>e.id===id&&e.type===type);if(found){clearTimeout(timer);listeners.delete(check);resolve(found.data);}};
  const timer=setTimeout(()=>{listeners.delete(check);reject(new Error(`timeout ${type} for ${methods.get(id)}; events=${events.filter(e=>e.id===id).map(e=>e.type).join(',')}`));},timeout);
  listeners.add(check);check();
});}
const result=(method,params)=>wait(rpc(method,params),'result');
const calls=async()=>{try{return(await fs.readFile(marker,'utf8')).trim().split('\n').length;}catch{return 0;}};
function memory(){
  const p=spawnSync('powershell.exe',['-NoProfile','-Command',`(Get-Process -Id ${child.pid}).WorkingSet64`],{encoding:'utf8',windowsHide:true});
  return Number(p.stdout.trim())||null;
}
try{
  await boot();metrics.idleRssBytes=memory();
  const config=(await result('settings.get')).config;
  config.qoderPath=path.join(root,'tests/fixtures/fake-qoder.cjs');
  await result('settings.set',{config});
  const catalog=await result('models');
  assert.deepEqual(catalog.qoder,['Efficient','DeepSeek-Flash','Qwen4-Max','Kimi-K3.1-Pro'],JSON.stringify(catalog));
  const index=await result('index',{root:sample});assert(index.files>=1);metrics.syntheticIndex=index;
  const selection={root:sample,path:'sample.py',language:'python',startLine:3,endLine:6,snapshot,
    fileHash:createHash('sha256').update(snapshot).digest('hex'),gitHead:null,dirty:false,question:'为什么要判断端点重合？'};
  const choice={provider:'qoder',route:'official',model:'Efficient'};
  const id=rpc('explain',{selection,choice});
  await wait(id,'approvalRequired');assert.equal(await calls(),0,'生成前必须确认');
  await result('approve',{requestId:id});const done=await wait(id,'done');assert.equal(done.status,'completed');
  const visible=events.filter(e=>e.id===id&&e.type==='text').map(e=>e.data.delta).join('');
  assert(visible.includes('sample.py:3'));assert(!visible.includes('CODE_READER_QUIZ'));assert(!visible.includes('两点间距离'));
  const quiz=await wait(id,'quiz');assert.equal(quiz.question,'端点相同时返回什么？');assert.equal(quiz.answer,undefined);
  const denied=rpc('reveal',{sessionId:done.sessionId});await wait(denied,'error');
  const gradeId=rpc('grade',{sessionId:done.sessionId,answer:'返回两点间距离'});
  await wait(gradeId,'approvalRequired');assert.equal(await calls(),1);await result('approve',{requestId:gradeId});
  const graded=await wait(gradeId,'done');assert.equal(graded.correct,true);
  assert.equal((await result('reveal',{sessionId:done.sessionId})).answer,'两点间距离');
  assert.equal((await result('progress',{root:sample})).accuracy,1);
  const cancelledId=rpc('explain',{selection,choice});await wait(cancelledId,'approvalRequired');
  await result('cancel',{requestId:cancelledId});assert.equal((await wait(cancelledId,'done')).status,'cancelled');
  await wait(rpc('approve',{requestId:cancelledId}),'error');assert.equal(await calls(),2);
  const history=await result('history',{root:sample});assert(history.some(s=>s.id===done.sessionId));assert(history.every(s=>s.context===undefined));
  config.projectPolicies[sample]='officialOnly';await result('settings.set',{config});
  await wait(rpc('explain',{selection,choice}),'error');assert.equal(await calls(),2);
  delete config.projectPolicies[sample];await result('settings.set',{config});
  if(process.env.CODE_READER_SAMPLE_PROJECT){
    const actual=process.env.CODE_READER_SAMPLE_PROJECT;
    metrics.realProjectIndex=await result('index',{root:actual});metrics.afterRealIndexRssBytes=memory();
    await fs.mkdir(path.join(root,'artifacts'),{recursive:true});
    await fs.copyFile(metrics.realProjectIndex.mapPath,path.join(root,'artifacts/project-map-sample.md'));
  }
  metrics.fakeFirstTextMs=done.firstTextMs;metrics.fakeCalls=await calls();
  await result('shutdown');await once(child,'exit');ws.close();
  events=[];await boot();const restored=await result('history',{root:sample});assert(restored.some(s=>s.id===done.sessionId&&s.quiz?.question));
  assert.equal((await result('progress',{root:sample})).accuracy,1);
  const usage=await result('usage');assert.equal(usage.ledger.entries[0].spent,0.024);
  const duplicate=spawn(binary,['--data-dir',data],{stdio:['pipe','pipe','pipe'],windowsHide:true});
  let duplicateError='';duplicate.stderr.on('data',b=>duplicateError+=b.toString());
  const [duplicateCode]=await once(duplicate,'exit');assert.notEqual(duplicateCode,0);assert(duplicateError.includes('另一个VSCode窗口'));
  metrics.singleInstanceLock=true;
  // 模拟扩展宿主消失：私有stdin关闭，后台应自退，不依赖正常shutdown消息。
  child.stdin.end();let eofTimer;
  await Promise.race([once(child,'exit'),new Promise((_,reject)=>{eofTimer=setTimeout(()=>reject(new Error('parent EOF shutdown timeout')),3000);})]);clearTimeout(eofTimer);
  metrics.parentEofShutdown=true;
  console.log(JSON.stringify({passed:true,...metrics},null,2));
}catch(error){
  console.error('Integration failure:',error);
  throw error;
}finally{
  ws?.terminate();
  if(child?.exitCode===null){const closed=once(child,'close');child.kill();await closed;}
  if(!path.resolve(tmp).startsWith(path.resolve(testBase)+path.sep))throw new Error('test cleanup escaped intended directory');
  await fs.rm(tmp,{recursive:true,force:true});
}
