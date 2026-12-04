// 生成只使用模拟 RPC 的真实页面验收；由隐藏浏览器执行，不读取任何用户配置。
import fs from 'node:fs/promises';
import path from 'node:path';
const source = await fs.readFile(new URL('../web/app.js', import.meta.url), 'utf8');
const bindings = (await fs.readFile(new URL('../web/model-bindings.js', import.meta.url), 'utf8')).replaceAll('export function ', 'function ');
const app = source.slice(source.indexOf('\n') + 1, source.lastIndexOf("invoke('runtime_flags')"));
const fixture = {
  qoderPath:'qodercli',qoderRegion:'international',qoderModel:'Efficient',
  roleBindings:{project:{provider:'qoder',route:'official',model:'DeepSeek-V4-Pro'},daily:{provider:'qoder',route:'official',model:'DeepSeek-Flash'}},
  routes:{official:{baseUrl:'https://api.deepseek.com',model:'',modelPrices:{}},relay:{baseUrl:'https://relay.example/v1',model:'',modelPrices:{}}},
  connections:[{id:'sample',name:'示例 API',protocol:'chatCompletions',model:'sample-model',baseUrl:'https://api.example/v1'}],
  workbuddy:{enabled:true,autoCheckin:false,dshDataDir:''}
};
const catalog = {qoder:['DeepSeek-V4-Pro','DeepSeek-Flash','Qwen4-Max','Kimi-K3.1-Pro'],qoderDetails:[{id:'qmodel_latest',name:'Qwen4-Max',creditMultiplier:0.4}],official:['deepseek-sample'],relay:['relay-sample'],workbuddy:{cn:[{id:'sample-cn',name:'国内示例',creditMultiplier:0.8}],global:[{id:'sample-global',name:'国际示例'}]}};
const mock = `
let saved=${JSON.stringify(fixture)};const calls=[];const catalog=${JSON.stringify(catalog)};
window.__TAURI__={core:{Channel:class{},invoke:async(name,{method,params}={})=>{
  if(name!=='backend_call')throw Error('Unexpected native command');calls.push({method,params});
  if(method==='settings.get')return {config:structuredClone(saved),keyStatus:{},modelCapabilities:{catalogRefresh:true,deepseekCatalogRefresh:true}};
  if(method==='settings.set'){saved=structuredClone(params.config);return {};}
  if(method==='models')return structuredClone(catalog);
  if(method==='usage')return {qoder:{planRemaining:75,addOnRemaining:25,source:'qoderControl'},ledger:{byModel:[]}};
  if(method==='connection.test')return {models:catalog[params.route]};
  throw Error('Unexpected RPC '+method);
}}};`;
const assertions = `
const check=(value,message)=>{if(!value)throw Error(message);};
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
async function click(label,scope=page){const target=[...scope.querySelectorAll('button')].find(b=>b.textContent===label);check(target,'Missing button '+label);target.click();for(let i=0;i<100&&target.disabled;i++)await tick();check(!target.disabled,'Button unfinished '+label);check(notice.dataset.error!=='true',notice.textContent);await tick();}
const roleCards=()=>[...page.querySelector('section').querySelector('.field-grid').children];
const change=(element,value)=>{element.value=value;element.dispatchEvent(new Event('change'));};
try {
 await connections(0);await tick();
 check(calls.some(c=>c.method==='models'),'目录未自动读取');
 let [project,daily]=roleCards();
 check(project.querySelectorAll('select').length===2,'角色缺少独立通道/模型');
 const providers=[...daily.querySelector('select').options].map(o=>o.value);
 for(const id of ['qoder:official','deepseek:official','deepseek:relay','api:sample','workbuddy:cn','workbuddy:global'])check(providers.includes(id),'缺少通道 '+id);
 check(project.textContent.includes('Qwen4-Max · x0.4'),'实时模型或倍率未显示');
 change(daily.querySelector('select'),'deepseek:official');
 check(daily.textContent.includes('填写对应价格'),'缺少待定价提示');
 const official=[...page.querySelectorAll('article')].find(a=>a.querySelector('h3')?.textContent.startsWith('DeepSeek 官方'));
 await click('读取模型目录并添加待定价项',official);
 const modelInput=[...official.querySelectorAll('input')].find(i=>i.value==='deepseek-sample');check(modelInput,'目录未填入模型');
 const priceRow=modelInput.closest('.row'),rates=priceRow.querySelectorAll('input[type=number]');
 check([...rates].every(i=>i.value===''),'未知价格被填成免费');rates[0].value='1';rates[1].value='2';
 await click('保存地址、模型与价格',official);
 check(saved.routes.official.modelPrices['deepseek-sample'].inputPerMillion===1,'价格未保存');
 [project,daily]=roleCards();
 check(daily.querySelector('select').value==='deepseek:official','刷新丢失通道草稿');
 change(daily.querySelectorAll('select')[1],JSON.stringify(['deepseek','official','deepseek-sample']));
 await click('保存角色');
 check(saved.roleBindings.project.model==='DeepSeek-V4-Pro','日常保存覆盖项目角色');
 check(saved.roleBindings.daily.provider==='deepseek','日常通道未保存');
 await click('刷新可用模型目录');
 check(calls.some(c=>c.method==='models'&&c.params.refresh===true),'刷新未强制重读目录');
 check(notice.textContent.includes('DeepSeek 官方 1 个，中转 1 个'),'刷新结果未分通道显示');
 [project,daily]=roleCards();change(daily.querySelector('select'),'workbuddy:cn');
 check(daily.querySelectorAll('select')[1].textContent.includes('国内示例 · x0.8'),'WorkBuddy 地区目录或倍率缺失');
 const auto=[...page.querySelectorAll('label')].find(l=>l.textContent.includes('打开管理器时检查'))?.querySelector('input');check(auto&&!auto.checked,'自动签到不应默认启用');
 document.getElementById('result').textContent=JSON.stringify({passed:true,channelSelection:true,independentRoles:true,automaticCatalog:true,forcedRefresh:true,unknownPricesBlank:true,workbuddyRegion:true,paidRequests:0});
}catch(error){document.getElementById('result').textContent=JSON.stringify({passed:false,error:error.message});}
`;
const escape = text => text.replaceAll('</script', '<\\/script');
const html = `<!doctype html><meta charset="utf-8"><div id="connection-dot"></div><div id="connection-label"></div><div id="notice" hidden></div><main id="page"></main><pre id="result">pending</pre><script type="module">${escape(mock+bindings+app+assertions)}</script>`;
const output = path.resolve(process.argv[2] || '.tools/manager-tests/connections.html');
await fs.mkdir(path.dirname(output),{recursive:true});await fs.writeFile(output,html);console.log(output);
