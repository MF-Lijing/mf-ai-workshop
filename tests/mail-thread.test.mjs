import test from 'node:test';
import assert from 'node:assert/strict';
import {newText,historyFor} from '../tools/lib/mail-thread.mjs';

test('strip the signature and previous message in common clients',()=>{
  for(const delimiter of ['你们的朋友\n签名\n________','________','From: Example','发件人：示例','-----原始邮件-----','On Tue, Example wrote:', '> quoted']){
    assert.equal(newText(`扫描件怎么办？\r\n\r\n${delimiter}\n旧信`),'扫描件怎么办？');
  }
  assert.equal(newText('> quoted'),'');
});
test('reconcile QQ IDs without leaking another recipient or topic',()=>{
  const a={address:'a',root:'1',localId:'local',serverId:'qq'};
  const b={...a,localId:'two',serverId:'qq2'};
  const rows=[a,b,{...a,root:'2',serverId:'other',localId:'x'},{...a,address:'b'}];
  assert.deepEqual(historyFor({references:['qq2']},'a',rows),[a,b]);
  assert.deepEqual(historyFor({inReplyTo:'local'},'a',rows),[a,b]);
  assert.deepEqual(historyFor({inReplyTo:'qq'},'c',rows),[]);
});
