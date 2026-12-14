// 登录值仅在本进程用于上游认证；输出只允许模型、用量、状态和正文。
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import * as core from './workbuddy-core.mjs';

const output = value => process.stdout.write(JSON.stringify(value) + '\n');
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (Buffer.byteLength(input) > 1024 * 1024) throw new Error('Input too large');
}
const request = JSON.parse(input);
const region = request.region;
if (!['cn', 'global'].includes(region)) throw new Error('Invalid region');
let loginProblem = '未读取到该地区当前 WorkBuddy 登录，请先在官方客户端登录。';
const loginDiagnostic = {currentFiles:0,encryptedFiles:0,parsedAccounts:0,nodeVersion:process.versions.node};
// 只有真正向 WorkBuddy 上游发起网络请求后，失败才可能已经产生费用。
let notSent = true;

async function currentCredential() {
  let key;
  for (const file of core.defaultDesktopAuthCandidates()) {
    let text;
    try { text = await fs.readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (Buffer.byteLength(text) > 1024 * 1024) continue;
    loginDiagnostic.currentFiles++;
    if (core.hasEncryptedCredentialFields(text)) {
      loginDiagnostic.encryptedFiles++;
      loginDiagnostic.componentFound = Boolean(core.discoverAppExecutable());
      if (!loginDiagnostic.componentFound) { loginProblem = '已发现加密登录，但未定位到 WorkBuddy 本机程序组件；请核对安装位置，无需反复登录。';continue; }
      key ??= await core.readAtRestKey();
    }
    const credential = core.parseWorkBuddyAuth(text, file, key);
    if (credential) loginDiagnostic.parsedAccounts++;
    if (credential && core.regionOf(credential.domain) === region) return credential;
  }
  if (request.dshDataDir && path.isAbsolute(request.dshDataDir)) {
    const vault = path.join(request.dshDataDir, 'workbuddy-vault');
    if (await fs.stat(vault).then(stat => stat.isDirectory(), () => false)) {
      // 仅复用显式指定的现有保管库；不导入客户端备份、不刷新或轮换账号。
      const store = new core.WorkBuddyCredentialStore({region,authDirs:[],
        ownPath:path.join(request.dshDataDir, region === 'cn' ? '.workbuddy-auth.json' : '.workbuddy-auth-global.json'),
        legacyOwnPath:path.join(request.dshDataDir, '.workbuddy-auth.json'),
        vaultDir:vault,resolveAtRestKey:core.readAtRestKey,
        refresh:async()=>{throw new Error('请在原客户端刷新登录');}});
      const accounts = await store.accounts();
      if (accounts.length > 1) { loginProblem = '指定的 DSH 保管库有多个账号，请在官方 WorkBuddy 客户端登录要使用的账号；不会自动挑选或轮换。';return undefined; }
      return await store.current();
    }
  }
  return undefined;
}

try {
  const credential = await currentCredential();
  if (!credential) {
    if (request.operation === 'generate') throw new Error('No current login');
    output({type:'result',data:{region,loggedIn:false,models:[],error:loginProblem,diagnostic:loginDiagnostic}});
  } else {
    const client = new core.WorkBuddyUpstreamClient();
    if (request.operation === 'generate') {
      const body = core.prepareChatBody(JSON.stringify({model:request.model,messages:request.messages,stream:true,max_tokens:request.maxOutputTokens,tools:[]}));
      notSent = false;
      const answer = await client.chatStream(credential, body, AbortSignal.timeout(570000));
      if (!answer.ok) throw new Error('Upstream request rejected');
      let pending = '', textBytes = 0;
      const decoder = new TextDecoder();
      let usage = {currency:'credits',known:false};
      function consumeLine(line) {
        if (!line.startsWith('data:')) return;
        const raw = line.slice(5).trim();if (!raw || raw === '[DONE]') return;
        const value = JSON.parse(raw);
        if (value.error) throw new Error('Upstream generation error');
        const delta = value.choices?.[0]?.delta;
        if (delta?.tool_calls?.length) throw new Error('Tool calls are not allowed');
        if (typeof delta?.content === 'string') {
          textBytes += Buffer.byteLength(delta.content);if (textBytes > 512 * 1024) throw new Error('Output too large');
          output({type:'text',text:delta.content});
        }
        const credits = value.credit ?? value.credits ?? value.usage?.credits;
        if (typeof credits === 'number' && Number.isFinite(credits) && credits >= 0) { usage.credits = credits;usage.known = true; }
        for (const [source,target] of [['prompt_tokens','inputTokens'],['completion_tokens','outputTokens'],['cached_tokens','cacheHitTokens']]) {
          const count = value.usage?.[source];if (Number.isSafeInteger(count) && count >= 0) usage[target] = count;
        }
      }
      for await (const buffer of answer.response.body) {
        pending += decoder.decode(buffer, {stream:true});
        if (Buffer.byteLength(pending) > 1024 * 1024) throw new Error('Frame too large');
        const lines = pending.split('\n');pending = lines.pop();
        for (const line of lines) consumeLine(line);
      }
      pending += decoder.decode();if (pending.trim()) consumeLine(pending);
      output({type:'usage',data:usage});
      if (!textBytes) throw new Error('No explanation returned');
      output({type:'result',data:{completed:true}});
    } else {
      const data = {region,loggedIn:true,accountKey:createHash('sha256').update(String(credential.uid ?? credential.uin) + ':' + region).digest('hex')};
      if (request.operation === 'models' || request.operation === 'inspect') {
        notSent = false;
        const roster = await client.fetchModels(credential, AbortSignal.timeout(16000));
        data.models = roster.models.map(model => ({id:model.id,name:model.name,creditMultiplier:model.creditMultiplier ?? null,isFree:null}));
        if (roster.degraded) data.catalogWarning = '上游目录仅部分可用，未使用写死的默认模型代替实时结果。';
      }
      if (request.operation !== 'models') {
        notSent = false;
        const credits = await client.fetchCredits(credential);
        data.remaining = credits.total;
        data.timestamp = new Date().toISOString();
        data.checkinSupported = region === 'cn';
        if (region === 'cn') {
          try {
            const status = await client.fetchCheckinStatus(credential);
            data.checkin = {active:status.active,todayCheckedIn:status.todayCheckedIn,dailyCredit:status.todayCredit};
            if (request.operation === 'checkin' && status.active && !status.todayCheckedIn) {
              const claim = await client.claimDailyCheckin(credential);
              data.checkin = {...data.checkin,todayCheckedIn:true,claimedCredit:claim.credit};
              try { data.remaining = (await client.fetchCredits(credential)).total; }
              catch { data.balanceWarning = '签到已确认，但余额刷新未完成。'; }
            }
          } catch { data.checkinError = '签到状态或领取失败，未记录为已领取；可稍后在官方客户端核对。'; }
        }
      }
      output({type:'result',data});
    }
  }
} catch {
  // 不转发可能包含账户或认证信息的第三方错误正文。
  output({type:'error',message:'WorkBuddy 连接未完成：请核对官方客户端当前登录、地区和网络；未自动重试或切换账号。',code:notSent ? 'not_sent' : 'possibly_billed'});
  process.exitCode = 1;
}
