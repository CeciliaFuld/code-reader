import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import WebSocket from '../extension/node_modules/ws/wrapper.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const binary=process.env.CODE_READER_BACKEND||path.join(root,'target/release/code-reader-backend.exe');
const base=process.env.CODE_READER_TEST_ROOT||path.join(root,'.tools/conversation-tests');await fs.mkdir(base,{recursive:true});
const test=await fs.mkdtemp(path.join(base,'run-'));
const project=path.join(test,'project');await fs.mkdir(project);
const snapshot='def distance(a, b):\n    return a + b\n\nprint(distance(1, 2))\n';
await fs.writeFile(path.join(project,'sample.py'),snapshot);
await fs.writeFile(path.join(project,'other.py'),'answer = 42\n');
await fs.writeFile(path.join(project,'README.md'),'# Demo\nA small arithmetic teaching fixture.\n');
const document=path.join(test,'python.md');await fs.writeFile(document,'# 列表推导式\n知识摘录标记：可以在构造列表时附带条件过滤。');
const capture=path.join(test,'capture.jsonl');
let data=path.join(test,'data');let child;let ws;let stderr='';let events=[];
const listeners=new Set();let calls=0;
async function boot(){
  stderr='';events=[];
  child=spawn(binary,['--data-dir',data],{windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,CODE_READER_FAKE_CAPTURE:capture}});
  child.stderr.on('data',chunk=>stderr+=chunk.toString());
  const startup=await new Promise((resolve,reject)=>{
    let output='';const timeout=setTimeout(()=>reject(new Error('启动超时 '+stderr)),10000);
    child.once('error',reject);child.once('exit',()=>{clearTimeout(timeout);reject(new Error('启动失败 '+stderr));});
    child.stdout.on('data',chunk=>{output+=chunk.toString();if(output.includes('\n')){clearTimeout(timeout);resolve(JSON.parse(output.split('\n')[0]));}});
  });
  const pair=await fetch('http://127.0.0.1:'+startup.port+'/pair',{method:'POST',headers:{Authorization:'Bearer '+startup.token}});
  const {sessionToken}=await pair.json();assert.equal(pair.status,200);
  ws=new WebSocket('ws://127.0.0.1:'+startup.port+'/ws',{headers:{Authorization:'Bearer '+sessionToken}});await once(ws,'open');
  ws.on('message',raw=>{events.push(JSON.parse(raw.toString()));for(const notify of listeners)notify();});
}
function send(method,params={}){const id=randomUUID();ws.send(JSON.stringify({id,method,params}));return id;}
function wait(id,type,timeout=15000){return new Promise((resolve,reject)=>{
  const check=()=>{const error=events.find(e=>e.id===id&&e.type==='error');if(error&&type!=='error'){clearTimeout(timer);listeners.delete(check);reject(new Error(error.data.message));return;}
    const value=events.find(e=>e.id===id&&e.type===type);if(value){clearTimeout(timer);listeners.delete(check);resolve(value.data);}};
  const timer=setTimeout(()=>{listeners.delete(check);reject(new Error('等候'+type+'超时；'+events.filter(e=>e.id===id).map(e=>e.type).join(',')));},timeout);
  listeners.add(check);check();
});}
const rpc=(method,params)=>wait(send(method,params),'result');
const choice={provider:'qoder',route:'official',model:'Efficient'};
const teaching={syntax:'auto',quiz:true,syntaxQuiz:true,logicQuiz:true,language:'zh',task:'logic'};
function selection(question,text=snapshot){return{root:project,path:'sample.py',language:'python',startLine:1,endLine:2,snapshot:text,fileHash:createHash('sha256').update(text).digest('hex'),gitHead:null,dirty:false,question};}
async function explain(id,question,options={}){
  const request=send('explain',{conversationId:id,selection:selection(question,options.snapshot),choice,teaching:options.teaching||teaching,followUp:!!options.followUp});
  await wait(request,'approvalRequired');
  const before=await captures();assert.equal(before.length,calls,'未确认时不能派发模型');
  await rpc('approve',{requestId:request});const done=await wait(request,'done');calls++;
  assert.equal(done.status,'completed');assert.equal(done.saved,true);return{request,done};
}
async function captures(){try{return(await fs.readFile(capture,'utf8')).trim().split('\n').filter(Boolean).map(s=>JSON.parse(s));}catch(error){if(error.code==='ENOENT')return[];throw error;}}
async function stop(){
  const process=child;
  // 启动失败时 exit 可能已经发生，不能再等待同一个事件而掩盖原始错误。
  if(process.exitCode!==null||process.signalCode!==null||!process.pid){ws?.close();child=undefined;ws=undefined;return;}
  const exited=once(process,'exit');ws?.close();process.stdin.end();await exited;child=undefined;ws=undefined;
}

try{
  await boot();
  const teacherPaths=(await rpc('manager.paths.get')).teachingFiles;
  assert.equal(teacherPaths.length,2);
  assert((await fs.readFile(teacherPaths[0],'utf8')).includes('项目内代码伴读 Agent 规则'));
  const config=(await rpc('settings.get')).config;config.qoderPath=path.join(root,'tests/fixtures/fake-qoder.cjs');
  config.roleBindings={project:{...choice,model:'DeepSeek-Flash'},daily:choice};await rpc('settings.set',{config});
  assert.equal(await rpc('conversation.open',{root:project,path:'sample.py',ensure:false}),null);
  const a=await rpc('conversation.open',{root:project,path:'sample.py'});
  await rpc('conversation.options',{id:a.id,teaching});
  assert.equal((await rpc('settings.get')).teachingCapabilities.quizTypes,true);
  const b=await rpc('conversation.open',{root:project,path:'other.py'});assert.notEqual(a.id,b.id);
  assert.equal((await rpc('conversation.open',{root:project,path:'sample.py'})).id,a.id);
  await rpc('conversation.draft',{id:a.id,draft:'保留这个文件的后续问题'});
  const first=await explain(a.id,'第一轮独有问题：为什么先求和？');
  assert(JSON.stringify((await captures())[0]).includes('一组两道小题'),'两类题型必须进入实际模型输入');
  const quiz=await wait(first.request,'quiz');assert.equal(quiz.answer,undefined);
  const grade=send('grade',{sessionId:first.done.sessionId,answer:'离线评分失败样例'});
  await wait(grade,'approvalRequired');await rpc('approve',{requestId:grade});assert.equal((await wait(grade,'done')).status,'failed');calls++;
  const raw=await rpc('conversation.get',{id:a.id,raw:true});
  assert.equal(raw.turns[0].status,'completed');assert.equal(raw.turns[0].gradeStatus,'failed');assert.equal(raw.turns[0].studentAnswer,'离线评分失败样例');
  assert.equal(raw.turns[0].quiz.answer,undefined);assert.equal(raw.turns[0].quiz.rubric,undefined);
  assert.equal((await rpc('memory.import',{paths:[document]})).imported,1);
  await explain(a.id,'列表推导式怎么写？第二轮独有问题', {followUp:true});
  const inputs=await captures();assert(inputs.at(-1).prompt.includes('第一轮独有问题'));assert(inputs.at(-1).prompt.includes('计算点到直线的距离'));
  assert(inputs[0].prompt.includes('源码版本优先于旧记忆'));
  assert(inputs[0].prompt.includes('输出语言和术语深度沿用已确认的教学设置'),'已批准Skill尾段不能被截断');
  assert(inputs[1].prompt.includes('学生作答后先指出正确之处'),'评分也使用已批准教学规则');
  assert(inputs.at(-1).prompt.includes('知识摘录标记'),'自然中文问题应检索到知识');
  assert.equal(inputs[0].cwd,inputs.at(-1).cwd,'同一文件对话使用稳定隔离目录');
  assert.equal((await rpc('conversation.get',{id:b.id})).turns.length,0);
  const fresh=snapshot.replace('a + b','a - b');await fs.writeFile(path.join(project,'sample.py'),fresh);
  await rpc('refresh',{root:project,paths:['sample.py']});
  const notes=await rpc('memory.list',{root:project});assert(notes.items.some(n=>n.kind==='codeNote'&&n.status==='stale'));
  const off=await explain(a.id,'完整解释但不出题',{snapshot:fresh,teaching:{...teaching,quiz:false,language:'en'}});
  assert.equal(off.done.quizError,null);assert(!events.some(e=>e.id===off.request&&e.type==='quiz'));
  const reset=await rpc('conversation.new',{root:project,path:'sample.py'});assert.notEqual(reset.id,a.id);
  assert.equal((await rpc('conversation.get',{id:a.id})).archived,true);await rpc('conversation.restore',{id:a.id});
  assert.equal((await rpc('conversation.open',{root:project,path:'sample.py'})).id,a.id);
  const preview=await rpc('opencode.import',{text:'{"provider":{"example":{"npm":"@ai-sdk/openai-compatible","options":{"baseURL":"https://example.invalid/v1","apiKey":"offline-placeholder"},"models":{"small":{}}}}}'});
  assert.equal(preview.connections.length,1);assert(!JSON.stringify(preview).includes('offline-placeholder'));
  const summary=send('project.summarize',{root:project});await wait(summary,'approvalRequired');await rpc('approve',{requestId:summary});const summaryDone=await wait(summary,'done');assert.equal(summaryDone.status,'completed');calls++;
  assert.equal((await captures()).at(-1).model,'DeepSeek-Flash','项目规划使用独立绑定模型');
  assert((await fs.readFile(summaryDone.frameworkPath,'utf8')).includes('模块与代码区块索引'));
  assert.equal(await fs.stat(path.join(project,'项目知识框架.md')).then(()=>true,()=>false),false,'知识文件不写入被阅读项目');
  assert((await rpc('memory.list',{root:project})).items.some(n=>n.kind==='projectSummary'));
  const moved=path.join(test,'moved');const move=await rpc('manager.moveData',{target:moved});assert.equal(move.sourcePreserved,true);
  assert(await fs.stat(path.join(data,'sessions.sqlite')));await stop();data=moved;await boot();
  const restored=await rpc('conversation.open',{root:project,path:'sample.py'});
  assert.equal(restored.id,a.id);assert.equal(restored.turnCount,3);assert.equal(restored.draft,'保留这个文件的后续问题');
  assert.equal(restored.teaching.syntaxQuiz,true);assert.equal(restored.teaching.logicQuiz,true);
  assert.equal(restored.turns[0].studentAnswer,'离线评分失败样例');assert.equal(restored.turns[0].quiz.answer,undefined);
  const report={version:JSON.parse(await fs.readFile(path.join(root,'extension/package.json'),'utf8')).version,fakeCalls:calls,approvedTeacherIncludedInExplanationAndGrading:true,teacherNotTruncated:true,fileConversationRestore:true,realMultiTurnInputs:true,stableQoderDirectory:true,gradingFailureRetainsExplanation:true,quizOptional:true,chineseKnowledgeRetrieval:true,sourceInvalidation:true,projectSummary:true,moveDataAndRestart:true,sourcePreserved:true,paidRequests:0};
  await fs.mkdir(path.join(root,'artifacts'),{recursive:true});await fs.writeFile(path.join(root,'artifacts/conversation-integration.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report));
}finally{if(child){try{await stop();}catch{child.kill();}}}
