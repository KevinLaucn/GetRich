import assert from 'node:assert/strict';
import test from 'node:test';
import {verifyWindowsReleaseTag} from '../release/verify-windows-release-tag.mjs';
const sha='1'.repeat(40),other='2'.repeat(40),tag='v0.1.59',repo='KevinLaucn/GetRich';
const archive=`https://github.com/${repo}/archive/${sha}.tar.gz`;
const input={sha,tag,repo,sourceNotice:`Source identity: ${sha}\nSource archive: ${archive}\n`};
function fixture({existing,draft={isDraft:true,tagName:tag,targetCommitish:sha},archiveFailure=false}={}) {
  const actions=[];let current=existing;
  return {actions,draft:()=>draft,checkAnonymousArchive:url=>{actions.push('source');assert.equal(url,archive);if(archiveFailure)throw Error('archive unavailable');},tagExists:()=>Boolean(current),createTag:(_repo,_tag,value)=>{actions.push('create');current=value;},resolveTag:()=>{actions.push('resolve');return current;}};
}
test('missing draft tag is created at exact commit only after anonymous source validation',()=>{
 const api=fixture();assert.equal(verifyWindowsReleaseTag(input,api),sha);assert.deepEqual(api.actions,['source','create','resolve']);
});
test('existing exact tag is never changed; mismatched tag fails closed',()=>{
 const exact=fixture({existing:sha});assert.equal(verifyWindowsReleaseTag(input,exact),sha);assert.deepEqual(exact.actions,['source','resolve']);
 const drift=fixture({existing:other});assert.throws(()=>verifyWindowsReleaseTag(input,drift),/never move/);assert.deepEqual(drift.actions,['source','resolve']);
});
test('draft target drift, published artifact and unavailable source cannot create a tag',()=>{
 for(const draft of [{isDraft:true,tagName:tag,targetCommitish:other},{isDraft:false,tagName:tag,targetCommitish:sha}]){
  const api=fixture({draft});assert.throws(()=>verifyWindowsReleaseTag(input,api));assert.deepEqual(api.actions,[]);
 }
 const unavailable=fixture({archiveFailure:true});assert.throws(()=>verifyWindowsReleaseTag(input,unavailable),/archive unavailable/);assert.deepEqual(unavailable.actions,['source']);
 const missing=fixture();assert.throws(()=>verifyWindowsReleaseTag({...input,sourceNotice:'wrong'},missing),/source notice/);assert.deepEqual(missing.actions,[]);
});
