export type Uri = {uri?:string;match?:number;uriChecksum?:string};
export type CustomField={name?:string;value?:string;type:number;linkedId?:number;originalLinked?:boolean;template?:boolean;localId?:string};
export type VaultCopyField='username'|'password'|'totp'|'cardNumber'|'cardCode'|'apiKey'|'sshPublicKey'|'sshFingerprint'|'notes';
export type VaultItem = {id:string;name:string;type:number;favorite:boolean;folderId?:string;archivedDate?:string;deletedDate?:string;reprompt:number;username?:string;uri?:string;uris?:Uri[];revisionDate?:string;creationDate?:string;hasTotp:boolean;hasApiKey?:boolean;restricted?:boolean;copyFields?:VaultCopyField[];canEdit:boolean;editRestriction?:string;canTrash:boolean};
export type VaultDetail=VaultItem & {notes?:string;fields?:CustomField[];login?:{username?:string;password?:string;uris?:Uri[];hasTotp?:boolean;passwordRevisionDate?:string;autofillOnPageLoad?:boolean;httpAuthenticationEnabled?:boolean};card?:Record<string,string>;identity?:Record<string,string>;sshKey?:Record<string,string>;bankAccount?:Record<string,string>;driversLicense?:Record<string,string>;passport?:Record<string,string>};
export type VaultDataset={items:VaultItem[];folders:{id:string;name:string}[];failures:number};
export type VaultKind='login'|'note'|'card'|'identity'|'ssh'|'api'|'totp';
export type VaultDraft={kind:VaultKind;name:string;notes:string;username:string;password:string;uris:Uri[];totp:string;totpChanged:boolean;autofillOnPageLoad?:boolean;httpAuthenticationEnabled?:boolean;favorite:boolean;archived:boolean;folderId:string;fields:CustomField[];card:Record<string,string>;identity:Record<string,string>;sshMode:'generate'|'import';sshPrivateKey:string;sshPassphrase:string};
export const typeNames:Record<number,string>={1:'登录',2:'安全笔记',3:'卡片',4:'身份',5:'SSH 密钥',6:'银行账户',7:'驾驶执照',8:'护照'};
export const kinds:ReadonlyArray<{id:VaultKind;name:string}>=[{id:'login',name:'登录'},{id:'card',name:'卡片'},{id:'identity',name:'身份'},{id:'note',name:'安全笔记'},{id:'ssh',name:'SSH 密钥'},{id:'api',name:'API 密钥'},{id:'totp',name:'2FA 验证'}];
export const cardFields=[['cardholderName','持卡人姓名'],['number','卡号'],['brand','卡片品牌'],['expMonth','到期月份'],['expYear','到期年份'],['code','安全码']] as const;
export const identityFields=[['title','称谓'],['firstName','名字'],['middleName','中间名'],['lastName','姓氏'],['company','公司'],['username','用户名'],['email','邮箱'],['phone','电话'],['address1','地址 1'],['address2','地址 2'],['address3','地址 3'],['city','城市'],['state','州 / 省'],['postalCode','邮政编码'],['country','国家 / 地区'],['ssn','社会保障号码'],['passportNumber','护照编号'],['licenseNumber','驾照编号']] as const;
export const matchNames=[['default','默认'],['0','基础域名'],['1','主机名'],['2','开头为'],['3','完全匹配'],['4','正则表达式'],['5','从不匹配']] as const;
const kindFor=(item:VaultDetail):VaultKind=>item.type===2?(item.hasApiKey?'api':'note'):item.type===3?'card':item.type===4?'identity':item.type===5?'ssh':'login';
const templateFields=(kind:VaultKind):CustomField[]=>kind==='api'?[{name:'API Key',value:'',type:1},{name:'Key ID / Client ID',value:'',type:0,template:true},{name:'环境',value:'',type:0,template:true},{name:'到期日期',value:'',type:0,template:true}]:kind==='ssh'?[{name:'登录用户',value:'',type:0,template:true},{name:'主机地址',value:'',type:0,template:true}]:[];
export function makeVaultDraft(item?:VaultDetail,kind:VaultKind='login',folderId=''):VaultDraft{
  const selected=item?kindFor(item):kind;
  return {kind:selected,name:item?.name??'',notes:item?.notes??'',username:item?.login?.username??'',password:item?.login?.password??'',uris:item?.login?.uris?.map(u=>({...u}))??[{uri:''}],totp:'',totpChanged:false,autofillOnPageLoad:item?.login?.autofillOnPageLoad,httpAuthenticationEnabled:item?.login?.httpAuthenticationEnabled,
    favorite:item?.favorite??false,archived:!!item?.archivedDate,folderId:item?.folderId??folderId,
    fields:[...(item?.fields??[]).map(f=>({...f,...(f.type===3?{originalLinked:true}:{})})),...templateFields(selected).filter(f=>!(item?.fields??[]).some(old=>old.name===f.name))].map(f=>({...f,localId:crypto.randomUUID()})),
    card:{...item?.card},identity:{...item?.identity},sshMode:'generate',sshPrivateKey:'',sshPassphrase:''};
}
