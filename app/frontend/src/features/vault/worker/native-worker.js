/* SPDX-License-Identifier: GPL-3.0-only. GetRich native client. The worker alone owns
 * the SDK, access token, cryptographic state and full decrypted item models.
 * The page can persist only the separately sealed icon snapshot. */
import {initSdk,VaultSession} from './sdk.js';
import {installVaultFetch} from './auth-diagnostics.js';
import {accountTransport,receiveDesktopTransport} from './desktop-transport.js';
import {parseVaultAccountBody,readVaultAccountResponse} from '../../../services/integrations/vaultwarden-account-contract.ts';
// Only these three fixed GetRich account endpoints may use the same-origin
// session cookie. Vaultwarden/network fetch continues to omit credentials.
const accountFetch=globalThis.fetch.bind(globalThis);
installVaultFetch();
// Load only the bundled WASM while the unlock form is open. No session or vault requests.
if(globalThis.isSecureContext)void initSdk();
async function accountRequest(path,method,body){
 const r=await accountTransport(path,method,parseVaultAccountBody(path,method,body),accountFetch);
 if(!r.ok)throw Object.assign(new Error(r.status===404?'保险库未保存主密码。':r.status===401||r.status===403?'保险库验证失败。':r.status===429?'验证次数过多，请稍后重试。':r.status===409?'保险库配置已变化，请重新验证。':'保险库保存或解锁失败，请重新验证。'),{status:r.status});
 return readVaultAccountResponse(path,method,r);
}
let verifiedCredential=null;let verifyTimer;let verifiedOrigin=null;
function forgetCredential(){clearTimeout(verifyTimer);verifiedCredential=null;}
async function readSaved(origin,accountPassword,withPin=false){
 if(typeof accountPassword!=='string'||!accountPassword)throw new Error('保险库解锁需要重新验证搞钱办登录密码。');
 const path='/api/account/integrations/vaultwarden/unlock';
 const challenge=await accountRequest(path,'POST',{origin,challenge:null});
 if(typeof challenge.challenge!=='string')throw new Error('保险库解锁挑战无效。');
 let saved;
 try{saved=await accountRequest(path,'POST',{origin,challenge:challenge.challenge,...(withPin?{pin:accountPassword}:{accountPassword})});}
 catch(error){if(withPin&&error.status===403)throw new Error('保险库解锁码不正确。');if(withPin&&error.status===429)throw new Error('保险库解锁码已锁定，请在集成设置中使用搞钱办登录密码重新设置。');throw error;}
 if(typeof saved.email!=='string'||typeof saved.masterPassword!=='string'||!saved.masterPassword)throw new Error('保险库未保存主密码。');
 return saved;
}

let session=null,items=[],folders=[],baseline=null;
const copyFields=i=>{
  if(!session.canView(i))return [];
  return [i.login?.username&&'username',i.login?.password&&'password',i.login?.totp&&'totp',i.card?.number&&'cardNumber',i.card?.code&&'cardCode',i.type===2&&(i.fields??[]).some(f=>f.name==='API Key'&&f.type===1&&f.value)&&'apiKey',i.sshKey?.publicKey&&'sshPublicKey',i.sshKey?.fingerprint&&'sshFingerprint',i.notes&&'notes'].filter(Boolean);
};
function copyValue(i,field){
  if(!copyFields(i).includes(field))throw Error('当前项目不能复制此字段。');
  const value=field==='username'?i.login.username:field==='password'?i.login.password:field==='totp'?session.totp(i.login.totp).code:field==='cardNumber'?i.card.number:field==='cardCode'?i.card.code:field==='apiKey'?i.fields.find(f=>f.name==='API Key'&&f.type===1&&f.value)?.value:field==='sshPublicKey'?i.sshKey.publicKey:field==='sshFingerprint'?i.sshKey.fingerprint:i.notes;
  if(typeof value!=='string'||!value)throw Error('当前项目没有可复制的字段。');return value;
}

const safeSummary=i=>({id:i.id,name:i.name,type:i.type,favorite:!!i.favorite,folderId:i.folderId,
  archivedDate:i.archivedDate,deletedDate:i.deletedDate,reprompt:i.reprompt,
  username:session.canView(i)?i.login?.username:undefined,
  uri:session.canView(i)?i.login?.uris?.[0]?.uri:undefined,uris:session.canView(i)?(i.login?.uris??[]).map(u=>({uri:u.uri,match:u.match})):undefined,revisionDate:i.revisionDate,creationDate:i.creationDate,hasTotp:session.canView(i)&&!!i.login?.totp,hasApiKey:session.canView(i)&&i.type===2&&(i.fields??[]).some(f=>f.type===1&&f.name==='API Key'&&!!f.value),restricted:!session.canView(i),
  copyFields:copyFields(i),canEdit:session.canEdit(i),editRestriction:session.editRestriction(i),canTrash:session.canTrash(i)});
const find=id=>{const item=items.find(i=>i.id===id);if(!item)throw new Error('项目不存在，请刷新。');return item;};
const fields=(list=[])=>list.map(f=>({name:f.name,value:f.value,type:f.type,linkedId:f.linkedId}));
const selected=i=>{
  const safe=safeSummary(i);
  if(!session.canView(i))return safe;
  return {...safe,notes:i.notes,fields:fields(i.fields),login:i.login?{username:i.login.username,password:i.login.password,uris:(i.login.uris??[]).map(u=>({uri:u.uri,match:u.match,uriChecksum:u.uriChecksum})),hasTotp:!!i.login.totp,passwordRevisionDate:i.login.passwordRevisionDate,autofillOnPageLoad:i.login.autofillOnPageLoad,httpAuthenticationEnabled:i.login.httpAuthenticationEnabled}:undefined,
    card:i.card,identity:i.identity,sshKey:i.sshKey,bankAccount:i.bankAccount,passport:i.passport,driversLicense:i.driversLicense};
};
function applyDataset(data){
  items=data.items.filter(i=>i.id);folders=data.folders.filter(f=>f.id);
  return {items:items.map(safeSummary),folders:folders.map(f=>({id:f.id,name:f.name})),failures:data.failures};
}
function clear(){items=[];folders=[];baseline=null;}
const assertSession=()=>{if(!session)throw new Error('请先登录保险库。')};
const focusEdit=id=>{const item=find(id);if(!session.canEdit(item))throw new Error('当前验证版不支持编辑该项目。');baseline={id,stamp:session.captureEdit(item),item};return selected(item)};
const readString=v=>typeof v==='string'?v:undefined;
const kindType={login:1,totp:1,note:2,api:2,card:3,identity:4,ssh:5};
const cardKeys=['cardholderName','number','brand','expMonth','expYear','code'];
const identityKeys=['title','firstName','middleName','lastName','address1','address2','address3','city','state','postalCode','country','company','email','phone','ssn','username','passportNumber','licenseNumber'];
function values(original,submitted,keys){
 const result={...(original||{})};
 for(const k of keys){const v=readString(submitted?.[k]);if(v!==undefined)result[k]=v||undefined;}
 return result;
}
function draft(item,input){
 if(typeof input.name!=='string'||!input.name.trim())throw new Error('请填写项目名称。');
 const kind=kindType[input.kind];if(!kind||item&&item.type!==kind)throw new Error('不支持修改已有项目类型。');
 if(input.folderId&&!folders.some(f=>f.id===input.folderId))throw new Error('项目文件夹已变化，请刷新后重试。');
 if(!Array.isArray(input.fields))throw new Error('项目字段无效。');
 const originalLinked=fields((item?.fields??[]).filter(f=>f.type===3));
 let originalLinkedIndex=0;
 const normalized=input.fields.filter(f=>!(f.template&&f.type===0&&!f.value)).map(f=>{
  if(![0,1,2,3].includes(f.type))throw new Error('不支持此自定义字段类型。');
  if(f.type===3){
    const canonical={name:f.name,value:f.value,type:3,linkedId:f.linkedId};
    if(originalLinkedIndex<originalLinked.length&&JSON.stringify(canonical)===JSON.stringify(originalLinked[originalLinkedIndex])){originalLinkedIndex++;return canonical;}
    if(f.originalLinked||kind!==1||![100,101].includes(f.linkedId)||f.value!==undefined||typeof f.name!=='string'||!f.name.trim())throw new Error('项目链接字段无效。');
    return {name:f.name,type:3,linkedId:f.linkedId};
  }
  if(typeof f.name!=='string'||!f.name.trim())throw new Error('请填写自定义字段名称。');
  if(f.type===2&&!['true','false'].includes(f.value))throw new Error('项目布尔字段无效。');
  return {name:f.name,value:readString(f.value),type:f.type};
 });
 if(originalLinkedIndex!==originalLinked.length)throw new Error('项目链接字段必须保持原样。');
 if(input.kind==='api'&&!normalized.some(f=>f.type===1&&f.name==='API Key'&&f.value))throw new Error('请填写 API 密钥。');
 let type;
 if(kind===1){
   const totp=input.totpChanged?(input.totp||undefined):item?.login?.totp;
   if(input.kind==='totp'&&!totp)throw new Error('请填写 2FA 密钥。');
   if(totp&&input.totpChanged){try{session.totp(totp);}catch{throw new Error('验证码密钥无效，请检查 Base32 或 otpauth URI。');}}
   type={login:{...(item?.login||{}),autofillOnPageLoad:typeof input.autofillOnPageLoad==='boolean'?input.autofillOnPageLoad:undefined,httpAuthenticationEnabled:typeof input.httpAuthenticationEnabled==='boolean'?input.httpAuthenticationEnabled:undefined,username:input.username||undefined,password:input.password||undefined,uris:(input.uris||[]).filter(u=>u.uri).map(u=>({uri:u.uri,match:u.match,...(u.uriChecksum?{uriChecksum:u.uriChecksum}:{})})),totp}};
 }else if(kind===2)type={secureNote:item?.secureNote??{type:0}};
 else if(kind===3)type={card:values(item?.card,input.card,cardKeys)};
 else if(kind===4)type={identity:values(item?.identity,input.identity,identityKeys)};
 else type={sshKey:item?.sshKey??(input.sshMode==='import'?session.importSsh(input.sshPrivateKey,input.sshPassphrase):session.generateSsh())};
 return {name:input.name.trim(),notes:input.notes||undefined,favorite:!!input.favorite,folderId:input.folderId||undefined,archivedDate:input.archived?(item?.archivedDate??new Date().toISOString()):undefined,fields:normalized,type};
}
async function confirmedWrite(action){
 try{const item=await action();if(!item?.id)throw Error('missing id');return {id:item.id};}
 catch(error){if(error?.name==='VaultEditConflict')throw error;const uncertain=new Error('项目写入结果待确认，请刷新保险库核对后再操作，避免重复创建。');uncertain.uncertain=true;throw uncertain;}
}
let queue=Promise.resolve();
self.onmessage=e=>{
 if(receiveDesktopTransport(e.data))return;
 const {id,kind,args=[]}=e.data||{};
 if(!Number.isSafeInteger(id))return;
 queue=queue.catch(()=>{}).then(async()=>{
  let result;
  try{
   if(kind==='login'||kind==='loginVerified'){
       verifiedOrigin=null;forgetCredential();clear();session?.destroy();session=new VaultSession(args[0]);
       const data=applyDataset(await session.signIn(args[1],args[2]));
       if(kind==='loginVerified'){
         verifiedOrigin=args[0];verifiedCredential={origin:args[0],email:args[1].trim().toLowerCase(),masterPassword:args[2]};
         verifyTimer=setTimeout(forgetCredential,60_000);result=true;
       }else result=data;
     }
   else if(kind==='autoLogin'){
     verifiedOrigin=null;forgetCredential();clear();session?.destroy();session=new VaultSession(args[0]);
     let saved;try{saved=await readSaved(args[0],args[2],args[3]===true);}finally{args[2]='';}
     try{if(args[1]&&saved.email.toLowerCase()!==args[1].toLowerCase())throw new Error('保险库账号已变化，请重新验证。');
       const data=applyDataset(await session.signIn(saved.email,saved.masterPassword));verifiedOrigin=args[0];result=args[1]?true:data;
     }finally{saved.masterPassword='';}
   }
   else if(kind==='resetPin'){
     assertSession();
     const config=args[0];
     const credential=verifiedCredential;
     if(!credential||!verifiedOrigin||verifiedOrigin.replace(/\/$/,'')!==config.origin.replace(/\/$/,''))throw Error('保险库账号验证已过期，请重新验证。');
     try{
       const challenge=await accountRequest('/api/account/integrations/vaultwarden/unlock','POST',{origin:config.origin,challenge:null});
       if(typeof challenge.challenge!=='string')throw Error('保险库验证挑战无效。');
       try{result=await accountRequest('/api/account/integrations/vaultwarden/pin','POST',{origin:config.origin,revision:config.revision,challenge:challenge.challenge,vaultEmail:credential.email,masterPassword:credential.masterPassword,pin:config.pin});}
       catch(error){if(error.status===403)throw Error('保险库账号或主密码与已保存配置不一致。请在集成设置重新连接。');if(error.status===429)throw Error('验证次数过多，请 15 分钟后再试。');throw error;}
     }finally{config.pin='';verifiedOrigin=null;forgetCredential();}
   }
   else if(kind==='saveVerified'){
     assertSession();
     const config=args[0];
     if(!verifiedOrigin||verifiedOrigin.replace(/\/$/,'')!==config.origin.replace(/\/$/,''))throw new Error('保险库地址已变化，请重新验证。');
     try{result=await accountRequest('/api/account/integrations/vaultwarden','PUT',{...config,...(verifiedCredential?{vaultEmail:verifiedCredential.email,masterPassword:verifiedCredential.masterPassword}:{})});}
     finally{verifiedOrigin=null;forgetCredential();}
   }
   else if(kind==='logout'){verifiedOrigin=null;forgetCredential();clear();session?.destroy();session=null;result=true;}
   else {
    assertSession();
    if(kind==='lock'){verifiedOrigin=null;forgetCredential();clear();await session.lock();result=true;}
    else if(kind==='unlock'){await session.unlock(args[0]);result=applyDataset(await session.items());}
    else if(kind==='list'){result=applyDataset(await session.items());}
    else if(kind==='iconScope'||kind==='iconOpen'||kind==='iconSeal'){result=await session.icons(kind,args[0]);}
    else if(kind==='detail'){result=selected(find(args[0]));}
    else if(kind==='copyValue'){result=copyValue(find(args[0]),args[1]);}
    else if(kind==='beginEdit'){result=focusEdit(args[0]);}
    else if(kind==='createFolder'){const name=typeof args[0]==='string'?args[0].trim():'';if(!name)throw new Error('请填写文件夹名称。');result=await confirmedWrite(()=>session.createFolder(name));}
    else if(kind==='create'){const input=draft(null,args[0]);result=await confirmedWrite(()=>session.create(input));}
    else if(kind==='save'){
      if(!baseline||baseline.id!==args[0])throw new Error('项目编辑已过期，请重新载入。');
      const input=draft(baseline.item,args[1]);result=await confirmedWrite(()=>session.edit(baseline.item,input,baseline.stamp));baseline=null;
    } else if(kind==='metadata'){
      const item=find(args[0]),field=args[1],value=args[2];
      if(!session.canEdit(item)||!['favorite','archived'].includes(field)||typeof value!=='boolean')throw Error('当前项目不能修改此状态。');
      const tag={1:'login',2:'secureNote',3:'card',4:'identity',5:'sshKey'}[item.type];
      if(!tag||!item[tag])throw Error('当前项目类型不支持此操作。');
      const input={name:item.name,notes:item.notes,favorite:field==='favorite'?value:item.favorite,folderId:item.folderId,fields:item.fields??[],type:{[tag]:item[tag]},archivedDate:field==='archived'?(value?item.archivedDate??new Date().toISOString():undefined):item.archivedDate};
      result=await confirmedWrite(()=>session.edit(item,input,session.captureEdit(item)));
    } else if(kind==='trash'){const item=find(args[0]);result=await confirmedWrite(async()=>{await session.trash(item);return {id:item.id};});}
    else if(kind==='restore'){const item=find(args[0]);result=await confirmedWrite(async()=>{await session.restore(item);return {id:item.id};});}
    else if(kind==='generatePassword'){result=session.generatePassword();}
    else if(kind==='totpBatch'){result=Object.fromEntries(args[0].slice(0,1000).flatMap(id=>{try{const i=find(id);if(!session.canView(i)||!i.login?.totp)return [];const {code,period}=session.totp(i.login.totp);return [[id,{code,period,remaining:period-Math.floor(Date.now()/1000)%period}]];}catch{return [];}}));}
    else if(kind==='totp'){const i=find(args[0]);if(!session.canView(i)||!i.login?.totp)throw new Error('验证码不可用。');result=session.totp(i.login.totp);}
    else throw new Error('不支持此操作。');
   }
   self.postMessage({id,ok:true,result});
  }catch(error){
   const message=typeof error?.message==='string'&&/^(当前|会话|无法|保险库|项目|不支持|请先|请填写|验证码|账号|验证|加密)/.test(error.message)?error.message:'无法完成操作，请检查账号、连接和权限。';
   self.postMessage({id,ok:false,error:message,conflict:error?.name==='VaultEditConflict',uncertain:!!error?.uncertain,status:error?.status});
  }
 });
};
