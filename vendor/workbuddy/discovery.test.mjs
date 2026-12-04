import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeRegistryOutput} from './workbuddy-core.mjs';
test('注册表 UTF-8 与 CP936 输出均保留中文 WorkBuddy 程序路径',()=>{
 const expected='    DisplayIcon    REG_SZ    E:\\应用\\WorkBuddyAI\\WorkBuddyAI.exe,0';
 const cp936=Buffer.from('20202020446973706c617949636f6e202020205245475f535a20202020453a5cd3a6d3c35c576f726b427564647941495c576f726b427564647941492e6578652c30','hex');
 assert.notEqual(cp936.toString('utf8'),expected);
 assert.equal(decodeRegistryOutput(cp936),expected);
 assert.equal(decodeRegistryOutput(Buffer.from(expected,'utf8')),expected);
});
