import VaultWorker from '@getrich/vault-sdk-worker?worker';
import { desktopPlatform, getActiveDesktopServer, isDesktopRuntime } from '@/lib/platform';
import { getMemoryCacheScope } from '@/lib/query-client';
import { VAULTWARDEN_SESSION_CLEAR, VaultwardenChangeEvent, publishVaultwardenChange } from '@/services/integrations/vaultwarden-capability';
import { readAccountSession } from '@/services/auth/account-session';
import { parseVaultAccountBody } from './vaultwarden-account-contract.ts';

type DesktopTransport = { desktopTransport:'request'; transportId:number; kind:'vault'|'account'; request:{url:string;method:string;headers:Record<string,string>;body?:string} };
type Reply = {id:number;ok:boolean;result:unknown;error?:string;conflict?:boolean;uncertain?:boolean;status?:number};

export class VaultClient {
  readonly worker = new VaultWorker();
  private next = 0;
  private pending = new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  private terminated = false;
  private readonly desktopServer = isDesktopRuntime() ? getActiveDesktopServer() : null;
  private readonly scope = getMemoryCacheScope();
  private desktopVaultOrigin: string | null = null;
  private lifecycleOrigin: string | null = null;
  private lifecycleOwner: string | null = null;
  private lifecycleCheck: Promise<void> | null = null;
  get pendingLifecycleCheck() { return this.lifecycleCheck; }
  /** Only an active GetRich vault session is gated; explicit setup/test
   * candidates can still verify credentials before committing configuration. */
  bindLifecycle(origin:string, owner:string){this.lifecycleOrigin=origin.replace(/\/$/,'');this.lifecycleOwner=owner.slice(owner.lastIndexOf('::')+2).toLowerCase();return this;}
  checkLifecycle():Promise<void>{
    if(!this.lifecycleOrigin)return Promise.resolve();
    if(this.terminated)return Promise.reject(Object.assign(new Error('保险库已关闭。'),{workerClosed:true}));
    if(this.lifecycleCheck)return this.lifecycleCheck;
    const origin=this.lifecycleOrigin;
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),10_000);
    this.lifecycleCheck=readAccountSession(controller.signal).then(session=>{
      if(this.terminated||getMemoryCacheScope()!==this.scope||session.email.toLowerCase()!==this.lifecycleOwner)throw Error('保险库会话已变化。');
      if(session.vaultwardenOrigin?.replace(/\/$/,'')!==origin){
        this.close('保险库服务已停用或配置已变化。',true);
        publishVaultwardenChange(new VaultwardenChangeEvent());
        throw Error('保险库服务已停用或配置已变化。');
      }
    }).catch(error=>{
      if(!this.terminated)this.close('无法验证保险库服务状态，请重新连接。',true);
      throw Object.assign(error instanceof Error?error:new Error('保险库服务不可用'),{workerClosed:true});
    }).finally(()=>{clearTimeout(timeout);this.lifecycleCheck=null;});
    return this.lifecycleCheck;
  }
  constructor(){
    this.worker.onmessage=({data:msg}:MessageEvent<Reply|DesktopTransport>)=>{
      if('desktopTransport' in msg){void this.handleDesktopTransport(msg);return;}
      const p=this.pending.get(msg.id);if(!p)return;this.pending.delete(msg.id);clearTimeout(p.timer);
      msg.ok?p.resolve(msg.result):p.reject(Object.assign(new Error(msg.error??'操作未完成'),{conflict:msg.conflict,uncertain:msg.uncertain,status:msg.status}));
    };
    this.worker.onerror=()=>this.close('加密工作单元启动或运行失败，请刷新浏览器重试。',true);
    if(this.desktopServer)this.worker.postMessage({desktopTransport:'enable'});
  }
  private ensureDesktopScope(){
    if(this.terminated||!this.desktopServer||getActiveDesktopServer()!==this.desktopServer||getMemoryCacheScope()!==this.scope||!this.desktopVaultOrigin)throw Error('保险库会话已变化。');
    return this.desktopServer;
  }
  private async handleDesktopTransport(message:DesktopTransport){
    const { transportId, kind, request }=message;
    let response;
    try {
      if(!Number.isSafeInteger(transportId))return;
      const server=this.ensureDesktopScope();
      if(kind==='account'){
        const body=parseVaultAccountBody(request.url,request.method,JSON.parse(request.body??'null'));
        if(body.origin.replace(/\/$/,'')!==this.desktopVaultOrigin)throw Error('invalid vault account origin');
        response=await desktopPlatform.httpRequest(server,{method:request.method,path:request.url,headers:{'content-type':'application/json','x-getrich-vault-unlock':'1'},body:JSON.stringify(body)});
      }else if(kind==='vault'){
        const target=new URL(request.url);
        if(target.origin!==server||target.username||target.password||target.hash||!/^\/vault\/(?:api|identity)\//.test(target.pathname))throw Error('invalid vault target');
        response=await desktopPlatform.vaultHttpRequest(server,{method:request.method,path:target.pathname+target.search,headers:request.headers,body:request.body});
      }else throw Error('invalid vault transport');
      this.ensureDesktopScope();
      if(!this.terminated)this.worker.postMessage({desktopTransport:'response',transportId,ok:true,response});
    }catch{
      if(!this.terminated)this.worker.postMessage({desktopTransport:'response',transportId,ok:false});
    }
  }
  async rpc<T>(kind:string,...args:unknown[]):Promise<T>{
    // TOTP is local-only and must not make one network request per second.
    // The open page separately revalidates the capability periodically.
    if(kind==='iconScope'||kind==='iconOpen'||kind==='iconSeal'){
      // Local SDK operations only. Never turn a cache hit into a network request.
      if(!this.lifecycleOrigin||this.scope!==getMemoryCacheScope())throw Error('保险库会话已变化。');
      if(this.desktopServer)this.ensureDesktopScope();
    }else if(kind!=='totpBatch')await this.checkLifecycle();
    return new Promise((resolve,reject)=>{
      if(this.terminated){reject(Object.assign(new Error('保险库已关闭。'),{workerClosed:true}));return;}
      if(this.desktopServer&&['login','loginVerified','autoLogin'].includes(kind)){
        try{const url=new URL(String(args[0]));if(url.origin!==this.desktopServer||url.protocol!=='https:'||url.username||url.password||url.hash||url.search||!['/vault','/vault/'].includes(url.pathname))throw Error('保险库必须使用当前 GetRich 服务的 /vault 地址。');this.desktopVaultOrigin=url.origin+'/vault';this.ensureDesktopScope();}catch(error){reject(error);return;}
      }
      const id=++this.next;const timer=setTimeout(()=>this.close('保险库请求超时，连接已关闭；请重新验证。',true),kind.startsWith('login')?60_000:30_000);this.pending.set(id,{resolve:v=>resolve(v as T),reject,timer});
      try{this.worker.postMessage({id,kind,args});}catch{this.close('加密工作单元通信失败。',true);}
    });
  }
  onUnexpectedClose?: (reason:string)=>void;
  close(reason='保险库已关闭。',unexpected=false){
    if(this.terminated)return;this.terminated=true;this.worker.terminate();
    for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(Object.assign(new Error(reason),{workerClosed:true}));}
    this.pending.clear();
    if(unexpected)this.onUnexpectedClose?.(reason);
  }
}

const canonical=(value:string)=>value.trim().replace(/\/$/,'');
let transfer:{owner:string;origin:string;client:VaultClient;timer:ReturnType<typeof setTimeout>}|null=null;
export function discardVaultHandoff(){
  if(!transfer)return;clearTimeout(transfer.timer);transfer.client.close();transfer=null;
}
export function stageVaultHandoff(owner:string,origin:string,client:VaultClient){
  discardVaultHandoff();
  transfer={owner,origin:canonical(origin),client,timer:setTimeout(discardVaultHandoff,30_000)};
}
export function claimVaultHandoff(owner:string,origin:string){
  if(!transfer)return null;
  if(transfer.owner!==owner||transfer.origin!==canonical(origin)){discardVaultHandoff();return null;}
  const client=transfer.client;clearTimeout(transfer.timer);transfer=null;return client;
}
window.addEventListener(VAULTWARDEN_SESSION_CLEAR,discardVaultHandoff);
window.addEventListener('pagehide',discardVaultHandoff);


/** Verify against the real vault in the Worker before attempting server-side
 * proof of the exact saved secret. Never send a client-asserted success flag. */
export async function resetVaultwardenPin<T>(owner: string, origin: string, revision: string, email: string, password: string, pin: string, signal: AbortSignal): Promise<T> {
  if(signal.aborted)throw new Error('保险库验证已取消。');
  const client=new VaultClient();
  client.bindLifecycle(origin,owner);
  const abort=()=>client.close('保险库验证已取消。');
  signal.addEventListener('abort',abort,{once:true});
  try {
    await client.rpc('loginVerified',origin,email,password);
    password='';
    if(signal.aborted)throw new Error('保险库验证已取消。');
    return await client.rpc<T>('resetPin',{origin,revision,pin});
  } finally {
    password='';pin='';
    signal.removeEventListener('abort',abort);
    client.close();
  }
}
