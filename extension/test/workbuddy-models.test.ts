import test from 'node:test';
import assert from 'node:assert/strict';
import {isChineseWorkBuddyModel} from '../src/protocol';
test('WorkBuddy 仅保留明确中国厂商系列，排除海外及不明自动路由',()=>{
 for(const id of ['deepseek-v4.1-flash','qwen4-max','kimi-k3.1-pro','glm-5.4','minimax-m4','hy4flash-free','step-5'])assert(isChineseWorkBuddyModel(id),id);
 for(const id of ['gpt-6.2-sol','gemini-4-hydrogen','claude-opus','grok-4.7','fast-model','balanced-model','primary-model','max-model','hybrid-gpt','unknown',''])assert(!isChineseWorkBuddyModel(id),id);
});
