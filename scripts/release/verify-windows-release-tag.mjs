import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** A GitHub draft can refer to a commit without creating its tag. Validate the
 * exact build and draft before creating a missing lightweight tag. Existing
 * tags are immutable: resolve their commit, never move or replace them. */
export function verifyWindowsReleaseTag({repo,tag,sha,sourceNotice}, api) {
  assert.match(repo,/^[\w.-]+\/[\w.-]+$/,'Invalid GitHub repository');
  assert.match(tag,/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/,'Invalid release version');
  assert.match(sha,/^[a-f0-9]{40}$/,'Invalid build commit');
  const draft=api.draft(repo,tag);
  assert.equal(draft.tagName,tag,'Unexpected release tag');
  assert.equal(draft.isDraft,true,'Release must still be a draft; never overwrite published release');
  assert.equal(draft.targetCommitish,sha,'Draft target must equal the exact build commit');
  assert.ok(sourceNotice.split(/\r?\n/).includes('Source identity: '+sha),'Client source notice must identify exact build');
  const archive=`https://github.com/${repo}/archive/${sha}.tar.gz`;
  assert.ok(sourceNotice.includes(archive),'Missing exact corresponding source archive');
  api.checkAnonymousArchive(archive);
  if(!api.tagExists(repo,tag))api.createTag(repo,tag,sha);
  assert.equal(api.resolveTag(repo,tag),sha,'Existing release tag points to a different commit; never move it');
  return sha;
}

function execute(command,args) {
  return execFileSync(command,args,{encoding:'utf8',stdio:['ignore','pipe','inherit']}).trim();
}
const githubApi={
  draft:(repo,tag)=>JSON.parse(execute('gh',['release','view',tag,'--repo',repo,'--json','tagName,isDraft,targetCommitish'])),
  // ls-remote succeeds with empty output only if the remote is reachable and
  // the precise ref is absent; auth/network errors fail instead of creating.
  tagExists:(repo,tag)=>Boolean(execute('git',['ls-remote','--tags','--refs',`https://github.com/${repo}.git`,`refs/tags/${tag}`])),
  createTag:(repo,tag,sha)=>execute('gh',['api','--method','POST',`repos/${repo}/git/refs`,'-f',`ref=refs/tags/${tag}`,'-f',`sha=${sha}`]),
  resolveTag:(repo,tag)=>execute('gh',['api',`repos/${repo}/commits/${tag}`,'--jq','.sha']),
  checkAnonymousArchive:url=>execute('curl',['--fail','--silent','--show-error','--location','--head','--max-time','60',url]),
};
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const sha=verifyWindowsReleaseTag({repo:process.env.GITHUB_REPOSITORY,tag:process.env.RELEASE_TAG,sha:process.env.GITHUB_SHA,sourceNotice:readFileSync(process.argv[2],'utf8')},githubApi);
  console.log(`Verified draft, exact tag and anonymous corresponding source for ${sha}`);
}
