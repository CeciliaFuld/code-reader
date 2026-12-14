// 生成只使用模拟 RPC 的真实页面验收；由隐藏浏览器执行，不读取任何用户配置。
import fs from 'node:fs/promises';
import path from 'node:path';
const source = await fs.readFile(new URL('../web/app.js', import.meta.url), 'utf8');
const bindings = (await fs.readFile(new URL('../web/model-bindings.js', import.meta.url), 'utf8')).replaceAll('export function ', 'function ');
const app = source.slice(source.indexOf('\n') + 1, source.lastIndexOf("invoke('runtime_flags')"));
const sampleRoot = '\\\\?\\C:\\work\\sample';
const otherRoot = '\\\\?\\C:\\work\\other';
const legacyRoot = '\\\\?\\C:\\work\\legacy';
const sampleDisplay = 'C:\\work\\sample';
const fixture = {
  qoderPath:'qodercli',qoderRegion:'international',qoderModel:'Efficient',
  roleBindings:{project:{provider:'qoder',route:'official',model:'DeepSeek-V4-Pro'},daily:{provider:'qoder',route:'official',model:'DeepSeek-Flash'}},
  routes:{official:{baseUrl:'https://api.deepseek.com',model:'',modelPrices:{}},relay:{baseUrl:'https://relay.example/v1',model:'',modelPrices:{}}},
  connections:[{id:'sample',name:'示例 API',protocol:'chatCompletions',model:'sample-model',baseUrl:'https://api.example/v1'}],
  workbuddy:{enabled:true,autoCheckin:false,dshDataDir:''},
  projectPolicies:{[sampleRoot]:'officialOnly',[legacyRoot]:'localOnly'}
};
const overview = { dataDir:'C:\\data', projects:[{name:'示例项目',root:sampleRoot},{name:'另一项目',root:otherRoot}] };
const catalog = {qoder:['DeepSeek-V4-Pro','DeepSeek-Flash','Qwen4-Max','Kimi-K3.1-Pro'],qoderDetails:[{id:'qmodel_latest',name:'Qwen4-Max',creditMultiplier:0.4}],official:['deepseek-sample'],relay:['relay-sample'],workbuddy:{cn:[{id:'sample-cn',name:'国内示例',creditMultiplier:0.8}],global:[{id:'sample-global',name:'国际示例'}]}};
const mock = `
let saved=${JSON.stringify(fixture)};const overview=${JSON.stringify(overview)};const calls=[];const catalog=${JSON.stringify(catalog)};
window.__TAURI__={core:{Channel:class{},invoke:async(name,{method,params}={})=>{
  if(name!=='backend_call')throw Error('Unexpected native command');calls.push({method,params});
  if(method==='settings.get')return {config:structuredClone(saved),keyStatus:{},modelCapabilities:{catalogRefresh:true,deepseekCatalogRefresh:true}};
  if(method==='settings.set'){saved=structuredClone(params.config);return {};}
  if(method==='manager.overview')return structuredClone(overview);
  if(method==='models')return structuredClone(catalog);
  if(method==='usage')return {qoder:{planRemaining:75.30000000000001,addOnRemaining:25,source:'qoderControl'},ledger:{month:'2026-12',byModel:[{provider:'qoder',model:'Qwen4-Max',spent:0.30000000000000004,unknownRequests:0,unit:'credits'}],entries:[{provider:'qoder',route:'official',unit:'credits',spent:1.2000000000000002,reserved:0.7000000000000001,unknownRequests:0}]}};
  if(method==='connection.test')return {models:catalog[params.route]};
  throw Error('Unexpected RPC '+method);
}}};`;
const assertions = `
const sampleRoot=${JSON.stringify(sampleRoot)};const otherRoot=${JSON.stringify(otherRoot)};const legacyRoot=${JSON.stringify(legacyRoot)};const sampleDisplay=${JSON.stringify(sampleDisplay)};
const check=(value,message)=>{if(!value)throw Error(message);};
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
async function click(label,scope=page){const target=[...scope.querySelectorAll('button')].find(b=>b.textContent===label);check(target,'Missing button '+label);target.click();for(let i=0;i<100&&target.disabled;i++)await tick();check(!target.disabled,'Button unfinished '+label);check(notice.dataset.error!=='true',notice.textContent);await tick();}
const roleCards=()=>[...page.querySelector('section').querySelector('.field-grid').children];
const change=(element,value)=>{element.value=value;element.dispatchEvent(new Event('change'));};
const sampleArticle=()=>[...page.querySelectorAll('article')].find(a=>a.querySelector('h3')?.textContent==='示例 API');
const priceRows=scope=>[...scope.querySelectorAll('.row')].filter(r=>r.querySelectorAll('input[type=number]').length===3);
const modelJson=model=>JSON.stringify(['api','sample',model]);
const sectionByTitle=title=>[...page.querySelectorAll('section')].find(s=>s.querySelector('h2')?.textContent===title);
window.confirm=()=>true;
try {
 await connections(0);await tick();
 check(calls.some(c=>c.method==='models'),'目录未自动读取');
 check(calls.some(c=>c.method==='manager.overview'),'未读取项目列表');
 check(page.textContent.includes('套餐剩余 75.3 credits'),'额度未去掉浮点尾数');
 check(page.textContent.includes('按所选模型估算结算'),'费用口径文案未更新');
 check(page.textContent.includes('Qwen4-Max 0.3 credits'),'按模型 spent 未格式化');
 check(page.textContent.includes('已结算 1.2 credits')&&page.textContent.includes('未结算预占 0.7 credits'),'账本 spent/reserved 未格式化');
 check(!page.textContent.includes('本应用按所选模型的实际结算'),'旧结算文案仍在');

 const feeSection=sectionByTitle('生成与费用');
 const budgets=[...feeSection.querySelectorAll('input[type=number]')].filter(i=>i.placeholder&&i.placeholder.includes('留空'));
 check(budgets.length===2,'缺少金额预算输入');
 const saveFee=[...feeSection.querySelectorAll('button')].find(b=>b.textContent==='保存生成设置');
 budgets[0].value='-1';saveFee.click();
 for(let i=0;i<20&&!notice.textContent.includes('预算');i++)await tick();
 check(notice.dataset.error==='true'&&notice.textContent.includes('预算请输入非负数字，或留空表示不限制'),'负数预算未被拦截: '+notice.textContent);
 // 浏览器会把无法解析的数字输入呈现为 badInput；这里分别模拟 badInput 与无穷大原始值。
 budgets[0].value='';
 Object.defineProperty(budgets[0],'validity',{value:{badInput:true,rangeUnderflow:false},configurable:true});
 saveFee.click();
 for(let i=0;i<20&&!notice.textContent.includes('预算');i++)await tick();
 check(notice.dataset.error==='true'&&notice.textContent.includes('预算请输入非负数字，或留空表示不限制'),'非法输入预算未被拦截: '+notice.textContent);
 delete budgets[0].validity;
 Object.defineProperty(budgets[0],'value',{value:'1e999',writable:true,configurable:true});
 saveFee.click();
 for(let i=0;i<20&&!notice.textContent.includes('预算');i++)await tick();
 check(notice.dataset.error==='true'&&notice.textContent.includes('预算请输入非负数字，或留空表示不限制'),'无穷预算未被拦截: '+notice.textContent);
 delete budgets[0].value;
 budgets[0].value='0';
 await click('保存生成设置',feeSection);
 check(saved.dailyLimit===0&&saved.monthlyLimit===null,'合法零预算未保存');

 let policySection=sectionByTitle('项目访问策略');
 check(policySection,'缺少项目访问策略区');
 let policySelects=[...policySection.querySelectorAll('select')];
 check(policySelects.length===2,'项目策略下拉数量不符 '+policySelects.length);
 check(policySelects[0].value==='officialOnly','已有项目策略未预选');
 check(policySelects[1].value==='normal','未设置项目应默认正常');
 check(policySection.textContent.includes(sampleDisplay)&&!policySection.textContent.includes(sampleRoot),'项目路径未去掉规范前缀');
 change(policySelects[0],'normal');change(policySelects[1],'localOnly');
 await click('保存项目访问策略',policySection);
 check(saved.projectPolicies[sampleRoot]==='normal','项目策略 normal 未保存');
 check(saved.projectPolicies[otherRoot]==='localOnly','项目策略未保存');
 check(saved.projectPolicies[legacyRoot]==='localOnly','失效旧策略键被清理');
 policySelects=[...policySection.querySelectorAll('select')];
 check(policySelects[0].value==='normal'&&policySelects[1].value==='localOnly','保存后策略未刷新');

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
 check(rates.length===3,'缺少缓存命中单价输入');
 check([...rates].every(i=>i.value===''),'未知价格被填成免费');rates[0].value='1';rates[1].value='2';rates[2].value='0.5';
 await click('保存地址、模型与价格',official);
 check(saved.routes.official.modelPrices['deepseek-sample'].inputPerMillion===1,'价格未保存');
 check(saved.routes.official.modelPrices['deepseek-sample'].cacheHitPerMillion===0.5,'缓存命中价未保存');
 check(saved.routes.official.cacheHitPerMillion===0.5,'默认模型缓存命中价未保存');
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

 // 连接保存只保留当前模型；保留其它通道未保存的角色草稿。
 let sample=sampleArticle();check(sample,'示例 API 连接缺失');
 await click('编辑',sample);
 sample=sampleArticle();check(sample&&sample.textContent.includes('保存连接'),'连接编辑器未打开');
 await click('添加模型价格',sample);
 const rowsAfterAdd=priceRows(sample);
 check(rowsAfterAdd.length===2,'添加模型行失败 '+rowsAfterAdd.length);
 const altInputs=[...rowsAfterAdd[1].querySelectorAll('input')];
 altInputs[0].value='sample-alt';altInputs[1].value='1';altInputs[2].value='2';altInputs[3].value='0.5';
 await click('保存连接',sample);
 let savedSample=saved.connections.find(c=>c.id==='sample');
 check(savedSample&&savedSample.models.includes('sample-model')&&savedSample.models.includes('sample-alt'),'连接模型集合未保存');
 check(savedSample.modelPrices['sample-alt']?.cacheHitPerMillion===0.5,'API 缓存命中单价未保存');
 check(savedSample.cacheHitPerMillion===null,'旧配置缺少缓存命中价应保存为 null');
 [project,daily]=roleCards();
 check(daily.querySelector('select').value==='workbuddy:cn','保存连接丢失其他通道角色草稿');

 // 移除模型：旧模型不再保留，引用它的角色草稿与已保存绑定都应清理。
 change(daily.querySelector('select'),'api:sample');
 let dailyModel=daily.querySelectorAll('select')[1];
 check([...dailyModel.options].some(o=>o.value===modelJson('sample-alt')),'新增模型未进入绑定选项');
 change(dailyModel,modelJson('sample-alt'));
 await click('保存角色');
 check(saved.roleBindings.daily?.provider==='api'&&saved.roleBindings.daily.model==='sample-alt','API 角色绑定未保存');
 sample=sampleArticle();check(sample&&sample.textContent.includes('保存连接'),'模型移除前编辑器应仍打开');
 const removeRow=priceRows(sample).find(r=>r.querySelector('input')?.value==='sample-alt');
 check(removeRow,'找不到待移除模型行');
 await click('移除模型',removeRow);
 await click('保存连接',sample);
 savedSample=saved.connections.find(c=>c.id==='sample');
 check(savedSample&&!savedSample.models.includes('sample-alt'),'已移除模型仍留在 connection.models');
 check(savedSample.models.length===1&&savedSample.models[0]==='sample-model','connection.models 未收敛到当前模型');
 check(saved.roleBindings.daily==null,'移除模型后失效角色绑定未清理');
 [project,daily]=roleCards();
 check(daily.querySelector('select').value==='','移除模型后角色通道草稿未清理');
 check([...daily.querySelectorAll('select')[1].options].every(o=>o.value!==modelJson('sample-alt')),'已移除模型仍在绑定选项');
 check(project.querySelector('select').value==='qoder:official','移除模型时误清其他角色草稿');
 await click('保存角色');
 check(saved.roleBindings.daily==null,'移除模型后保存角色写回旧绑定');

 // 删除连接：同步清理草稿；之后保存角色不能把旧 API 绑定写回。
 change(daily.querySelector('select'),'api:sample');
 dailyModel=daily.querySelectorAll('select')[1];
 check([...dailyModel.options].some(o=>o.value===modelJson('sample-model')),'删除前 API 模型选项缺失');
 change(dailyModel,modelJson('sample-model'));
 await click('保存角色');
 check(saved.roleBindings.daily?.route==='sample','删除前 API 绑定未保存');
 sample=sampleArticle();check(sample&&sample.textContent.includes('删除连接'),'删除前编辑器应仍打开');
 await click('删除连接',sample);
 check(!saved.connections.some(c=>c.id==='sample'),'连接未删除');
 check(saved.roleBindings.daily==null,'删除连接后已保存角色未清理');
 [project,daily]=roleCards();
 check(daily.querySelector('select').value==='','删除连接后角色通道草稿未清理');
 const deleteProviders=[...daily.querySelector('select').options].map(o=>o.value);
 check(!deleteProviders.includes('api:sample'),'已删除连接仍在通道选项');
 check([...daily.querySelectorAll('select')[1].options].every(o=>o.value!==modelJson('sample-model')),'已删除连接模型仍在绑定选项');
 await click('保存角色');
 check(saved.roleBindings.daily==null,'删除连接后保存角色写回旧 API 绑定');
 check(saved.roleBindings.project?.model==='DeepSeek-V4-Pro','删除连接误改项目角色');

 document.getElementById('result').textContent=JSON.stringify({passed:true,channelSelection:true,independentRoles:true,automaticCatalog:true,forcedRefresh:true,unknownPricesBlank:true,workbuddyRegion:true,policyPersistence:true,cacheHitPrice:true,roleDraftCleanup:true,moneyFormat:true,paidRequests:0});
}catch(error){document.getElementById('result').textContent=JSON.stringify({passed:false,error:error.message,stack:String(error.stack||'').slice(0,400)});}
`;
const escape = text => text.replaceAll('</script', '<\\/script');
const html = `<!doctype html><meta charset="utf-8"><div id="connection-dot"></div><div id="connection-label"></div><div id="notice" hidden></div><main id="page"></main><pre id="result">pending</pre><script type="module">${escape(mock+bindings+app+assertions)}</script>`;
const output = path.resolve(process.argv[2] || '.tools/manager-tests/connections.html');
await fs.mkdir(path.dirname(output),{recursive:true});await fs.writeFile(output,html);console.log(output);
