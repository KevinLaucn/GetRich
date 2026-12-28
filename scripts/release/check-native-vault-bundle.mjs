import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

// Both released frontends must carry the same pinned official SDK worker;
// a dev source path or disabled placeholder is a release blocker.
const dist=resolve(process.argv[2]??'dist');
const assets=join(dist,'assets');
const entries=await readdir(assets);
const wasm=entries.filter(n=>/^bitwarden_wasm_internal_bg-[\w-]{6,}\.wasm$/.test(n));
const worker=entries.filter(n=>/^native-worker-[\w-]{6,}\.js$/.test(n));
assert.equal(wasm.length,1,'Expected exactly one bundled Vault SDK WASM');
assert.equal(worker.length,1,'Expected exactly one bundled Vault SDK worker');
assert.ok(!entries.some(n=>n.startsWith('vault-worker-disabled')),'Release must not contain disabled worker');
assert.ok(!entries.some(n=>/HarmonyOS.*\.ttf$/i.test(n)),'Non-GPL bundled HarmonyOS font is forbidden in combined release');
const bytes=await readFile(join(assets,wasm[0]));
assert.equal(bytes.subarray(0,4).toString('hex'),'0061736d','Invalid WebAssembly');
assert.equal(createHash('sha256').update(bytes).digest('hex'),'5d1bac9dcecdbf8f8995f34e4a10a87b94a0895923b4f457f427497d03435794','SDK binary differs from pinned official package');
const lock=JSON.parse(await readFile(new URL('../../package-lock.json', import.meta.url),'utf8'));
assert.equal(lock.packages['node_modules/@bitwarden/sdk-internal'].version,'0.2.0-main.1277');
const sourceNotice=await readFile(join(dist,'licenses/GETRICH-CLIENT-SOURCE.txt'),'utf8');
const licenses=await readFile(join(dist,'licenses/LICENSES.txt'),'utf8');
assert.match(licenses,/GNU GENERAL PUBLIC LICENSE/,'Missing GPL notice');
assert.match(licenses,/GNU AFFERO GENERAL PUBLIC LICENSE/,'Missing Vaultwarden asset license');
assert.match(licenses,/SIL OPEN FONT LICENSE/,'Missing font notice');
const expectedCommit=process.env.GETRICH_SOURCE_COMMIT||process.env.GITHUB_SHA;
if(expectedCommit){
  assert.match(expectedCommit,/^[a-f0-9]{40}$/);
  assert.ok(sourceNotice.includes('Source identity: '+expectedCommit),'Source identity differs from build');
  assert.ok(sourceNotice.includes('https://github.com/KevinLaucn/GetRich/archive/'+expectedCommit+'.tar.gz'),'Missing exact corresponding source archive');
}

for(const file of entries.filter(n=>/\.(?:js|map|json)$/.test(n))){
 const source=await readFile(join(assets,file),'utf8');
 assert.ok(!/GetRich-Vault-Client|\/Volumes\/|GETRICH_VAULT_SDK_WORKER_PATH/.test(source),'Development path in release: '+file);
 assert.ok(!/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|github_pat_[A-Za-z0-9_]{40,}|gh[pousr]_[A-Za-z0-9]{30,}/.test(source),'Secret pattern in release: '+file);
}
console.log('Native vault release guard: exact official WASM and bundled worker present; no developer path.');
