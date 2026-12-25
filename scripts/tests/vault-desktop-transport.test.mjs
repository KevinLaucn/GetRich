import assert from 'node:assert/strict';
import test from 'node:test';
import { accountTransport, receiveDesktopTransport, vaultTransport } from '../../app/frontend/src/features/vault/worker/desktop-transport.js';

test('desktop worker wraps scoped IPC responses with original URL and no body for 204', async () => {
  const messages=[];
  const originalSelf=globalThis.self;
  const originalLocation=Object.getOwnPropertyDescriptor(globalThis,'location');
  globalThis.self={postMessage(message){messages.push(message);}};
  Object.defineProperty(globalThis,'location',{value:{origin:'http://tauri.localhost'},configurable:true});
  try {
    const ordinary=await vaultTransport('https://vault.example.test/vault/api/sync',{},async()=>new Response('direct'));
    assert.equal(await ordinary.text(),'direct');
    receiveDesktopTransport({desktopTransport:'enable'});
    const url='https://vault.example.test/vault/identity/accounts/prelogin/password';
    const pending=vaultTransport(url,{method:'POST',body:'synthetic',headers:{'content-type':'application/json'}},async()=>assert.fail('must use native IPC'));
    await new Promise(resolve=>setImmediate(resolve));
    const sent=messages.shift();
    assert.equal(sent.request.url,url);
    assert.equal(sent.kind,'vault');
    assert.equal(sent.request.body,'synthetic');
    receiveDesktopTransport({desktopTransport:'response',transportId:sent.transportId,ok:true,response:{status:200,headers:{'content-type':'application/json'},body:'{}',url:'https://untrusted.invalid'}});
    const response=await pending;
    assert.equal(response.url,url,'official WASM fetch parser must receive original target URL');
    assert.deepEqual(await response.json(),{});
    const account=accountTransport('/api/account/integrations/vaultwarden/unlock','POST',{origin:'https://vault.example.test/vault'},()=>assert.fail('native account path must use IPC'));
    const unlock=messages.shift();
    assert.equal(unlock.kind,'account');
    assert.equal(unlock.request.headers['x-getrich-vault-unlock'],'1');
    receiveDesktopTransport({desktopTransport:'response',transportId:unlock.transportId,ok:true,response:{status:204,headers:{},body:''}});
    assert.equal((await account).body,null);
  } finally {
    if(originalSelf===undefined) delete globalThis.self; else globalThis.self=originalSelf;
    if(originalLocation) Object.defineProperty(globalThis,'location',originalLocation); else delete globalThis.location;
  }
});
