// 只供离线集成测试使用。产品配置不引用此文件。
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('--tools --strict-mcp-config --mcp-config --setting-sources --settings --permission-mode --max-model-request-retries --max-output-tokens --max-turns --no-session-persistence --output-format --cwd --model');
  process.exit(0);
}
if (args.includes('--list-models')) { console.log('MODEL\nEfficient\nDeepSeek-Flash'); process.exit(0); }
if (args.includes('--sdk')) {
  const lines = require('node:readline').createInterface({input:process.stdin});
  lines.on('line', line => {
    const packet = JSON.parse(line);
    const type = packet.request.type;
    const response = type === 'daemon.initialize' ? {daemon_protocol_version:2} : type === 'daemon.get_models' ? {models:[
      {value:'efficient',displayName:'Efficient',isEnabled:true,priceFactor:0.1},
      {value:'dfmodel',displayName:'DeepSeek-Flash',isEnabled:true,priceFactor:0.1},
      {value:'qmodel_latest',displayName:'Qwen4-Max',isEnabled:true,priceFactor:0.4},
      {value:'kmodel_latest',displayName:'Kimi-K3.1-Pro',isEnabled:true,priceFactor:1}
    ]} : {usage:{userType:'test',userQuota:{total:100,used:9,remaining:91,unit:'credits'}}};
    process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:packet.request_id,response}})+'\n');
  });
} else {
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => prompt += chunk);
process.stdin.on('end', async () => {
  if (process.env.CODE_READER_FAKE_MARKER) fs.appendFileSync(process.env.CODE_READER_FAKE_MARKER, 'run\n');
  if (process.env.CODE_READER_FAKE_CAPTURE) fs.appendFileSync(process.env.CODE_READER_FAKE_CAPTURE, JSON.stringify({prompt,cwd:process.cwd(),model:args[args.indexOf('--model')+1]})+'\n');
  const grading = prompt.includes('CODE_READER_GRADE');
  if (grading && prompt.includes('离线评分失败样例')) { process.stderr.write('offline grading failure\n'); process.exitCode=1; return; }
  const projectPlanning = prompt.includes('你是项目阅读向导');
  const body = projectPlanning ? '# 项目作用\n算术教学项目。\n\n## 模块与代码区块索引\n`sample.py:1-2` 提供distance函数。\n\n## 阅读顺序\n先读README，再读sample.py。\n\n## 覆盖缺口\n这是假模型验收，不代表真实项目判断。'
    : grading
    ? '你的回答正确：端点相同时退化为两点间距离。\n<CODE_READER_GRADE>{"correct":true}</CODE_READER_GRADE>'
    : '# 一句话\n计算点到直线的距离。\n\n## 逐段\n`sample.py:3` 处理端点重合的边界。\n\n## 语法与概念\n先判断没有方向的情况。\n\n## 项目角色\n当前片段是距离计算函数；没有运行项目测试。\n\n## 坑与边界\n直线与线段距离不同。\n<CODE_READER_QUIZ>{"question":"端点相同时返回什么？","answer":"两点间距离","rubric":["识别重合端点"],"concepts":["边界条件"]}</CODE_READER_QUIZ>';
  const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
  emit({type:'system',subtype:'init',model:'Efficient',tools:[]});
  // 跨块拆分隐藏标签，验证答案不会被流式渲染泄漏。
  for (let i=0;i<body.length;i+=11) {
    emit({type:'assistant',message:{content:[{type:'text',text:body.slice(i,i+11)}]}});
    await new Promise(resolve => setTimeout(resolve,2));
  }
  emit({type:'result',subtype:'success',result:body,total_credits:0.012,duration_ms:180});
});
}
