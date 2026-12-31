/* SPDX-License-Identifier: GPL-3.0-only. Pinned to the SDK used by
 * Bitwarden Web Vault 2026.11.5. No cryptographic primitives implemented here. */
import * as sdk from '@bitwarden/sdk-internal';
import * as glue from '@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.js';
import wasmUrl from '@bitwarden/sdk-internal/bitwarden_wasm_internal_bg.wasm?url';
import {resetAuthDiagnostics,authDiagnosticMessage} from './auth-diagnostics.js';
import {iconScope,openIcons,sealIcons} from './icon-snapshot.ts';
let ready;
export function initSdk(){
  if(!ready){
    ready=(async()=>{
      const wasm=await WebAssembly.instantiateStreaming(fetch(wasmUrl),{'./bitwarden_wasm_internal_bg.js':glue});
      sdk.init(wasm.instance.exports);
      return sdk;
    })();
    // A failed preload is retryable. Sign-in awaits the original promise and reports its error.
    ready.catch(()=>{ready=undefined;});
  }
  return ready;
}
const repository=(items=[])=>{
  const map=new Map(items.map(x=>[x.id,x]));
  return {get:async id=>map.get(id)??null,list:async()=>[...map.values()],
    set:async(id,v)=>{map.set(id,v)},setBulk:async values=>{for(const [id,v] of values)map.set(id,v)},
    remove:async id=>{map.delete(id)},removeBulk:async ids=>{for(const id of ids)map.delete(id)},removeAll:async()=>map.clear()};
};
const bridge=()=>{
  const values=new Map;
  return {
    clear:()=>values.clear(),
    impl:new Proxy({}, {get(_,name){
      if(typeof name!=='string')return undefined;
      if(name.startsWith('set_'))return async v=>{values.set(name.slice(4),v)};
      if(name.startsWith('get_'))return async()=>values.get(name.slice(4))??null;
      if(name.startsWith('clear_'))return async()=>{values.delete(name.slice(6))};
    }})
  };
};

// Exact encrypted revision snapshot (key order is immaterial). No plaintext.
const stable=(v)=>v===null||typeof v!=='object'?JSON.stringify(v):Array.isArray(v)?'['+v.map(stable).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}';

const deviceId=crypto.randomUUID();
export class VaultSession {
  #base;#sdk;#client;#managed;#bridge;#token;#expires;#email;#unlockData;#accountState;#userId;#pre;#repo;#folderRepo;#snapshots=new Map();#locked=true;
  #iconScope;
  constructor(base=location.origin+'/vault'){
    const u=new URL(base);
    if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||!['/','/vault','/vault/'].includes(u.pathname))throw new Error('保险库地址无效。');
    this.#base=u.origin+(u.pathname.startsWith('/vault')?'/vault':'');
  }
  async signIn(email,password){
    this.destroy();resetAuthDiagnostics();
    let complete=false,stage='sdk';
    try{
      if(!globalThis.isSecureContext)throw new Error('保险库登录需要受信任的安全浏览器上下文。');
      this.#sdk=await initSdk();
      this.#managed=new this.#sdk.ManagedSettingsClient();
      this.#client=new this.#sdk.PasswordManagerClient({get_access_token:async()=>this.#token},{apiUrl:this.#base+'/api',identityUrl:this.#base+'/identity',deviceType:'ChromeBrowser',deviceIdentifier:deviceId,bitwardenClientVersion:'2026.11.5'},this.#managed);
      const login=this.#client.auth().login();
      stage='prelogin';this.#pre=await login.get_password_prelogin(email.trim().toLowerCase());
      stage='token';const result=await login.login_via_password({loginRequest:{clientId:'web',device:{deviceType:'ChromeBrowser',deviceIdentifier:deviceId,deviceName:'GetRich Vault'}},email:email.trim().toLowerCase(),password,preloginResponse:this.#pre});
      const auth=result.Authenticated;
      if(!auth?.accessToken||auth.forcePasswordReset)throw new Error('当前账号需要额外授权，不能在本验证版继续。');
      this.#token=auth.accessToken;this.#expires=auth.expiresAt;this.#email=email.trim().toLowerCase();
      stage='sync';const sync=await this.#syncRaw();
      if(sync.profile?.organizations?.length || sync.profile?.twoFactorEnabled)throw new Error('当前验证版仅支持个人密码账号，不支持组织或额外认证。');
      if(!auth.wrappedAccountCryptoState?.V2)throw new Error('当前验证版仅支持已验证的 V2 加密账号。');
      const u=sync.userDecryption?.masterPasswordUnlock;
      if(!u?.masterKeyWrappedUserKey||!u?.salt)throw new Error('保险库解锁协议不受支持。');
      this.#unlockData={kdf:this.#pre.kdf,masterKeyWrappedUserKey:u.masterKeyWrappedUserKey,salt:u.salt,containedKeyId:u.containedKeyId??undefined};
      this.#accountState=auth.wrappedAccountCryptoState;
      this.#userId=sync.profile.id;
      this.#bridge=bridge();this.#client.km_state_bridge().register_bridge_impl(this.#bridge.impl);
      this.#register(sync);
      stage='unlock';await this.unlock(password);
      // Decrypt the same response that supplied the account state and revision baseline.
      stage='sync';const data=await this.#decryptItems(sync);
      complete=true;
      return data;
    }catch(error){
      // Never surface upstream messages, server payloads, request URLs or account identifiers.
      const safe=typeof error?.message==='string'&&['当前账号需要额外授权，不能在本验证版继续。','当前验证版仅支持个人密码账号，不支持组织或额外认证。','当前验证版仅支持已验证的 V2 加密账号。','保险库解锁协议不受支持。','无法解锁，请核对主密码。','保险库登录需要受信任的安全浏览器上下文。'].includes(error.message);
      if(safe)throw error;
      if(stage==='sdk')throw new Error('加密工作单元初始化失败，请刷新后重试（WebAssembly 或浏览器安全限制）。');
      if(stage==='prelogin'||stage==='token')throw new Error(authDiagnosticMessage(stage,error));
      if(stage==='sync')throw new Error('保险库已认证但同步失败，请检查服务连通和账号权限。');
      throw new Error('保险库解锁失败，请确认账号加密版本。');
    }finally{if(!complete)this.destroy();}
  }
  #assertToken(){if(!this.#token||Date.now()>=this.#expires)throw new Error('会话已过期，请重新登录。');}
  async #syncRaw(){
    this.#assertToken();
    const r=await fetch(this.#base+'/api/sync',{headers:{Authorization:'Bearer '+this.#token,'Bitwarden-Client-Version':'2026.11.5','Bitwarden-Client-Name':'web'},cache:'no-store',redirect:'error',credentials:'omit'});
    if(!r.ok)throw new Error('保险库同步失败，请重新登录或稍后重试。');
    return r.json();
  }
  #register(sync){
    this.#repo=repository(sync.ciphers??[]);this.#folderRepo=repository(sync.folders??[]);
    this.#snapshots=new Map((sync.ciphers??[]).map(x=>[x.id,stable(x)]));
    this.#client.platform().state().register_client_managed_repositories({cipher:this.#repo,folder:this.#folderRepo,local_user_data_key_state:repository(),organization_shared_key:repository(),send:repository(),policy:repository(),organization:repository()});
  }
  async unlock(password){
    this.#assertToken();
    if(!this.#client||!this.#locked)throw new Error('保险库状态不允许解锁。');
    try {
      await this.#client.unlock().unlock({legacy:{userId:this.#userId,kdfParams:this.#pre.kdf,email:this.#email,accountCryptographicState:this.#accountState,method:{masterPasswordUnlock:{password,master_password_unlock:this.#unlockData}}}});
      this.#locked=false;
    } catch {
      try { await this.#client.unlock().lock(); } catch {}
      this.#locked=true;throw new Error('无法解锁，请核对主密码。');
    }
  }
  async items(){
    this.#assertToken();if(this.#locked)throw new Error('保险库已锁定。');
    const sync=await this.#syncRaw();
    this.#snapshots=new Map((sync.ciphers??[]).map(x=>[x.id,stable(x)]));
    if(this.#repo){await this.#repo.removeAll();await this.#repo.setBulk((sync.ciphers??[]).map(x=>[x.id,x]));await this.#folderRepo.removeAll();await this.#folderRepo.setBulk((sync.folders??[]).map(x=>[x.id,x]));}else this.#register(sync);
    return this.#decryptItems(sync);
  }
  async #decryptItems(sync){
    this.#assertToken();if(this.#locked)throw new Error('保险库已锁定。');
    // The SDK accepts the canonical API cipher fields directly, including V2
    // opaque sealed data. SDK returns successes and failures without dropping the latter silently.
    const result=await this.#client.vault().ciphers().decrypt_list_full_with_failures(sync.ciphers??[]);
    return {items:result.successes??[],failures:(result.failures??[]).length,folders:this.#client.vault().folders().decrypt_list(sync.folders??[])};
  }
  async icons(kind,value){
    this.#checkWrite();
    if(kind==='iconScope'){
      const scope=await iconScope(value,this.#base,this.#userId,this.#email);
      if(this.#iconScope&&this.#iconScope!==scope)throw Error();
      return this.#iconScope=scope;
    }
    if(!this.#iconScope)throw Error();
    const local=this.#client.crypto();
    try{return kind==='iconSeal'?sealIcons(local,this.#iconScope,value):openIcons(local,this.#iconScope,value);}
    finally{local.free();}
  }
  captureEdit(item){return this.#snapshots.get(item.id);}
  get email(){return this.#email;}
  get locked(){return this.#locked;}
  get signedIn(){return !!this.#token;}
  canView(item){return !!item.id&&!item.organizationId&&!item.partial&&item.viewPassword===true&&item.reprompt===0;}
  editRestriction(item){
    if(!this.canView(item))return '此项目受权限、共享状态或额外验证限制，暂不可编辑。';
    if(item.deletedDate)return '请先从废纸篓恢复项目，再编辑。';
    if(!item.edit)return '此项目没有编辑权限。';
    if(item.attachments?.length||item.attachmentDecryptionFailures?.length)return '此项目含附件，当前版本暂不支持安全编辑。';
    if(item.login?.fido2Credentials?.length)return '此项目含通行密钥，当前版本暂不支持安全编辑。';
    if(![1,2,3,4,5].includes(item.type))return '当前版本暂不支持编辑此项目类型。';
    if((item.login?.uris??[]).some(uri=>typeof uri.uri!=='string'||!uri.uri))return '此项目存在不完整的网址字段，暂不可安全编辑。';
    if((item.fields??[]).some(f=>![0,1,2,3].includes(f.type)))return '此项目含暂不支持的自定义字段，暂不可安全编辑。';
    return undefined;
  }
  canEdit(item){return this.editRestriction(item)===undefined;}
  canTrash(item){return this.canView(item)&&item.edit&&[1,2,3,4,5].includes(item.type)&&(item.deletedDate?item.permissions?.restore!==false:item.permissions?.delete!==false);}
  createFolder(name){this.#checkWrite();return this.#client.vault().folders().create({name});}
  importSsh(privateKey,passphrase){this.#checkWrite();try{return this.#sdk.import_ssh_key(privateKey,passphrase||undefined);}catch{throw new Error('无法导入私钥，请检查格式或口令。');}}
  generatePassword(){this.#checkWrite();return this.#client.generator().password({lowercase:true,uppercase:true,numbers:true,special:true,length:24,avoidAmbiguous:true,minLowercase:1,minUppercase:1,minNumber:1,minSpecial:1});}
  generateSsh(){this.#checkWrite();try{return this.#sdk.generate_ssh_key('Ed25519');}catch{throw new Error('无法生成 SSH 密钥。');}}
  #checkWrite(){this.#assertToken();if(this.#locked)throw new Error('保险库已锁定。');}
  async create(input){
    this.#checkWrite();
    const {name,notes,favorite,type,fields,folderId,archivedDate}=input;
    return this.#client.vault().ciphers().create({name,notes:notes||undefined,favorite,reprompt:0,type,fields,collectionIds:[],organizationId:undefined,folderId,archivedDate});
  }
  async edit(item,input,baseline){
    this.#checkWrite();
    if(!this.canEdit(item)||!baseline)throw new Error('当前验证版不能安全编辑此项目。');
    const fresh=await this.#syncRaw();
    const current=(fresh.ciphers??[]).find(x=>x.id===item.id);
    if(!current||stable(current)!==baseline){
      const conflict=new Error('项目已在其他客户端修改，未覆盖。请重新载入并审查后再提交。');
      conflict.name='VaultEditConflict';throw conflict;
    }
    // The provider's revision guard is time-tolerant, not a strict server-side
    // atomic CAS. This exact preflight avoids known stale overwrites; the
    // residual network race remains a release blocker for uncontrolled concurrent edits.
    this.#checkWrite();
    return this.#client.vault().ciphers().edit({id:item.id,organizationId:undefined,folderId:input.folderId,favorite:input.favorite,reprompt:item.reprompt,name:input.name,notes:input.notes||undefined,fields:input.fields,type:input.type,revisionDate:item.revisionDate,archivedDate:input.archivedDate,attachments:item.attachments??[],key:item.key});
  }
  async checkFresh(item){
    const baseline=this.#snapshots.get(item.id);
    const raw=await this.#syncRaw();
    const current=(raw.ciphers??[]).find(x=>x.id===item.id);
    if(!baseline||!current||stable(current)!==baseline){const conflict=new Error('项目已在其他客户端修改，未覆盖。请刷新后再操作。');conflict.name='VaultEditConflict';throw conflict;}
  }
  async trash(item){this.#checkWrite();if(!this.canTrash(item)||item.deletedDate)throw new Error('当前项目不可删除。');await this.checkFresh(item);this.#checkWrite();return this.#client.vault().ciphers().soft_delete(item.id);}
  async restore(item){this.#checkWrite();if(!this.canTrash(item)||!item.deletedDate)throw new Error('当前项目不可恢复。');await this.checkFresh(item);this.#checkWrite();return this.#client.vault().ciphers().restore(item.id);}
  totp(key){this.#checkWrite();return this.#client.vault().totp().generate_totp(key)}
  async lock(){
    this.#locked=true;
    try{await this.#client?.unlock().lock()}catch{
      this.destroy();throw new Error('保险库已注销。');
    }
  }
  destroy(){
    this.#locked=true;this.#iconScope=undefined;this.#snapshots.clear();this.#bridge?.clear();this.#bridge=undefined;
    try{this.#client?.free()}catch{}try{this.#managed?.free()}catch{}
    this.#client=this.#managed=this.#repo=this.#folderRepo=this.#token=this.#expires=this.#email=this.#unlockData=this.#accountState=this.#userId=this.#pre=undefined;
  }
}
