import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';

test('WorkBuddy 当前账号、分区签到幂等与中文 SSE/末帧费用', async () => {
  const base = path.resolve(process.env.CODE_READER_TEST_ROOT ?? '.tools/workbuddy-tests');await fs.mkdir(base,{recursive:true});
  const dir = await fs.mkdtemp(path.join(base,'worker-'));
  await fs.copyFile(new URL('./worker.mjs',import.meta.url),path.join(dir,'worker.mjs'));
  const auth = path.join(dir,'current.json'), count=path.join(dir,'claims.txt');
  const stub = `import fs from 'node:fs/promises';
export const defaultDesktopAuthCandidates=()=>[${JSON.stringify(auth)}];
export const hasEncryptedCredentialFields=()=>false;
export const parseWorkBuddyAuth=text=>({uid:'fixture',domain:JSON.parse(text).domain});
export const regionOf=domain=>domain==='workbuddy.ai'?'global':'cn';
export const prepareChatBody=source=>source;
export class WorkBuddyUpstreamClient {
 async fetchModels(){return {models:[{id:'kimi-fixture',name:'Kimi',creditMultiplier:0.79}]};}
 async fetchCredits(){return {total:100+30*Number(await fs.readFile(${JSON.stringify(count)},'utf8').catch(()=>'0'))};}
 async fetchCheckinStatus(){return {active:true,todayCheckedIn:Number(await fs.readFile(${JSON.stringify(count)},'utf8').catch(()=>'0'))>0,todayCredit:30};}
 async claimDailyCheckin(){const n=Number(await fs.readFile(${JSON.stringify(count)},'utf8').catch(()=>'0'));await fs.writeFile(${JSON.stringify(count)},String(n+1));return {credit:30};}
 async chatStream(_credential,source){const body=JSON.parse(source);if(body.max_tokens!==1800||body.tools.length!==0||body.model!=='kimi-fixture')throw Error('request contract');
  const bytes=new TextEncoder().encode('data:'+JSON.stringify({choices:[{delta:{content:'语法讲解'}}]})+'\\n\\n'+'data:'+JSON.stringify({credit:0.42,usage:{prompt_tokens:12,completion_tokens:4}}));
  const at=bytes.indexOf(0xe8)+1;return {ok:true,response:new Response(new ReadableStream({start(c){c.enqueue(bytes.slice(0,at));c.enqueue(bytes.slice(at));c.close();}}))};}
}`;
  await fs.writeFile(path.join(dir,'workbuddy-core.mjs'),stub);
  async function run(request){return await new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[path.join(dir,'worker.mjs')],{windowsHide:true,stdio:['pipe','pipe','pipe']});let text='';
    const timer=setTimeout(()=>{child.kill();reject(Error('Worker timeout'));},5000);
    child.stdout.on('data',chunk=>text+=chunk);child.stderr.on('data',()=>{});child.on('error',reject);
    child.on('exit',code=>{clearTimeout(timer);assert.equal(code,0);resolve(text.trim().split('\n').map(line=>JSON.parse(line)));});
    child.stdin.end(JSON.stringify(request));
  });}
  await fs.writeFile(auth,JSON.stringify({domain:'workbuddy.cn'}));
  const inspect=(await run({region:'cn',operation:'inspect'})).at(-1).data;
  assert.equal(inspect.remaining,100);assert.equal(inspect.models[0].creditMultiplier,0.79);
  assert.equal(await fs.stat(count).then(()=>true,()=>false),false,'只读查询不能领取');
  const first=(await run({region:'cn',operation:'checkin'})).at(-1).data;assert.equal(first.checkin.claimedCredit,30);assert.equal(first.remaining,130);
  await run({region:'cn',operation:'checkin'});assert.equal(await fs.readFile(count,'utf8'),'1','今日已领不重复领取');
  const stream=await run({region:'cn',operation:'generate',model:'kimi-fixture',messages:[{role:'user',content:'fixture'}],maxOutputTokens:1800});
  assert.equal(stream.filter(packet=>packet.type==='text').map(packet=>packet.text).join(''),'语法讲解');
  assert.equal(stream.find(packet=>packet.type==='usage').data.credits,0.42,'最后一帧没有换行也不能漏记费用');
  await fs.writeFile(auth,JSON.stringify({domain:'workbuddy.ai'}));
  const global=(await run({region:'global',operation:'checkin'})).at(-1).data;
  assert.equal(global.checkinSupported,false);assert.equal(await fs.readFile(count,'utf8'),'1','国际版不调用国内领取');
});
