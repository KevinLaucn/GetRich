import test from 'node:test';
import assert from 'node:assert/strict';
import { emergencyDraftKey, parseEmergencyDraftKey, clearEmergencyDrafts, readEmergencyDraft } from '../../app/frontend/src/lib/mail-draft-emergency.ts';

function storage() {
  const data = new Map();
  return { get length(){ return data.size; }, key:i=>[...data.keys()][i]??null, getItem:k=>data.get(k)??null,
    setItem:(k,v)=>data.set(k,v), removeItem:k=>data.delete(k) };
}
const scope='https://app.example.test:443::person@example.test::live';
const identity={scope,mailbox:'mailbox:1',id:'draft-1',kind:'reply',thread:'thread:1',source:'source:1'};
const record={writerId:'writer',seq:2,updatedAt:100,sender:'mailbox:1',draft:{body:'unsaved'}};

test('emergency draft scope survives reload and cleanup parses exact scope and mailbox',()=>{
  const s=storage();
  const key=emergencyDraftKey(identity);
  assert.deepEqual(parseEmergencyDraftKey(key),identity);
  s.setItem(key,JSON.stringify(record));
  const other=emergencyDraftKey({...identity,scope:scope+'-other'});
  s.setItem(other,JSON.stringify(record));
  clearEmergencyDrafts(s,i=>i.scope!==scope);
  assert.equal(s.length,1);
  assert.ok(s.getItem(key));
  clearEmergencyDrafts(s,i=>i.scope===scope&&i.mailbox==='mailbox:1');
  assert.equal(s.length,0);
});
test('new compose cannot adopt reply or another thread, and exact version/id wins',()=>{
  const s=storage();
  const key=emergencyDraftKey(identity);
  s.setItem(key,JSON.stringify(record));
  assert.equal(readEmergencyDraft(s,{...identity,kind:'new',thread:'',source:''},undefined),undefined);
  assert.equal(readEmergencyDraft(s,{...identity,source:'different'},undefined),undefined);
  assert.equal(readEmergencyDraft(s,identity,'draft-2'),undefined);
  assert.equal(readEmergencyDraft(s,identity,'draft-1',90),undefined);
  assert.deepEqual(readEmergencyDraft(s,identity,undefined)?.identity,identity);
  const other=emergencyDraftKey({...identity,id:'draft-2'});
  s.setItem(other,JSON.stringify(record));
  assert.equal(readEmergencyDraft(s,identity,undefined),undefined);
  assert.equal(readEmergencyDraft(s,identity,'draft-1')?.record.draft.body,'unsaved');
  s.setItem(key,JSON.stringify({...record,baseVersion:90}));
  assert.equal(readEmergencyDraft(s,identity,'draft-1',90)?.record.draft.body,'unsaved');
});
