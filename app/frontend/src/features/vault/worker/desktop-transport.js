/* SPDX-License-Identifier: GPL-3.0-only */
// Dedicated worker-to-host RPC. Only the native desktop client uses this path;
// browser fetch remains direct, with no token or plaintext relay to GetRich.
let desktop=false, next=0;
const pending = new Map();
export function receiveDesktopTransport(message) {
  if (message?.desktopTransport === 'enable') { desktop=true; return true; }
  if (message?.desktopTransport !== 'response') return false;
  const request=pending.get(message.transportId);
  if (!request) return true;
  pending.delete(message.transportId);
  clearTimeout(request.timer);
  if (!message.ok) request.reject(new Error('保险库网络请求未完成。'));
  else {
    const {status,headers,body}=message.response;
    const response=new Response(status===204||status===304?null:body,{status,headers});
    // The official Rust/Wasm fetch adapter parses the Response URL. A JS
    // constructed response has an empty URL, so bind the original validated
    // target rather than accepting any URL reported by the transport.
    Object.defineProperty(response,'url',{value:request.url});
    request.resolve(response);
  }
  return true;
}
function dispatch(kind,request) {
  return new Promise((resolve,reject)=>{
    const transportId=++next;
    const timer=setTimeout(()=>{pending.delete(transportId);reject(new Error('保险库网络请求超时。'));},30_000);
    pending.set(transportId,{resolve,reject,timer,url:request.url});
    self.postMessage({desktopTransport:'request',transportId,kind,request});
  });
}
export async function vaultTransport(input,init,underlying) {
  if (!desktop) return underlying(input,init);
  const request=new Request(input,init);
  const target=new URL(request.url);
  // The application-hosted WASM is not sent through the network bridge.
  if (target.origin===globalThis.location.origin) return underlying(request);
  const headers=Object.fromEntries(request.headers.entries());
  return dispatch('vault',{url:target.href,method:request.method,headers,body:['GET','HEAD'].includes(request.method)?undefined:await request.text()});
}
export function accountTransport(path,method,body,underlying) {
  if (!desktop) return underlying(new URL(path,globalThis.location.origin),{method,headers:{'Content-Type':'application/json','x-getrich-vault-unlock':'1'},credentials:'same-origin',redirect:'error',cache:'no-store',body:JSON.stringify(body)});
  return dispatch('account',{url:path,method,headers:{'Content-Type':'application/json','x-getrich-vault-unlock':'1'},body:JSON.stringify(body)});
}
