import { PageLoading, Spinner } from '@/components/ui/spinner';
import { VaultUnlockCodeInput } from '@/components/common/VaultUnlockCodeInput';
import { getMemoryCacheScope } from '@/lib/query-client';
import { getVaultwardenConfig } from '@/services/integrations/vaultwarden';
import { VaultPinResetDialog } from '@/components/common/VaultPinResetDialog';
import type { VaultwardenConfigurationResponse } from '@/services/http-client';
import {useEffect,useLayoutEffect,useMemo,useRef,useState,type FormEvent,type ReactNode} from 'react';
import {LayoutGrid,Star,KeyRound,FileText,CreditCard,Contact,Terminal,Timer,Archive,Trash2,LockKeyhole,Plus,Eye,EyeOff,Copy,RefreshCw,ChevronDown,ChevronRight,ArrowLeft,Folder,ShieldCheck,EllipsisVertical,Pencil,ExternalLink,TriangleAlert,CircleAlert} from 'lucide-react';
import {WorkspaceSplit,WorkspaceSplitSidebar,WorkspaceSplitMain,WorkspaceListHeader,WorkspaceSidebarToggleButton,useWorkspaceSidebarCollapsed} from '@/components/common/WorkspaceSplit';
import {WorkspaceNavigation,WorkspaceNavigationCount,type WorkspaceNavigationRow} from '@/components/common/WorkspaceNavigation';
import {WorkspaceAction} from '@/components/common/WorkspaceAction';
import {WorkspaceInput,WorkspaceSearch} from '@/components/common/WorkspaceField';
import {WorkspaceSecretInput} from '@/components/common/WorkspaceSecretInput';
import {DropdownMenu,DropdownMenuTrigger,DropdownMenuRadioGroup} from '@/components/ui/dropdown-menu';
import {WorkspaceMenuContent,WorkspaceMenuItem} from '@/components/common/WorkspaceMenu';
import './vault-workspace.css';
import {Button} from '@/components/ui/button';
import {Switch} from '@/components/ui/switch';
import {Tooltip,TooltipTrigger,TooltipContent} from '@/components/ui/tooltip';
import {desktopPlatform} from '@/lib/platform';
import {Dialog,DialogHeader,DialogTitle} from '@/components/ui/dialog';
import {WorkspaceDialogContent} from '@/components/common/WorkspaceDialogContent';
import {ScrollArea} from '@/components/ui/scroll-area';
import {AlertDialog,AlertDialogAction,AlertDialogCancel,AlertDialogContent,AlertDialogDescription,AlertDialogFooter,AlertDialogHeader,AlertDialogTitle} from '@/components/ui/alert-dialog';
import {notify} from '@/components/common/notifications';
import {Alert,AlertTitle,AlertDescription,AlertAction} from '@/components/reui/alert';
import {claimVaultHandoff,VaultClient} from '@/services/integrations/vaultwarden-session';
import {useVaultwardenOwner,VAULTWARDEN_SESSION_CLEAR} from '@/services/integrations/vaultwarden-capability';
import {indexVaultItems,vaultCategories} from './vault-category-index';
import {VaultOfficialWebLink} from './VaultOfficialWebLink';
import {VaultPlatformIcon} from './VaultPlatformIcon';
import {VaultSiteIconSession} from './vault-site-icons';
import {VaultIconStore} from './vault-icon-store';
import {VaultItemForm} from './VaultItemForm';
import {cardFields,identityFields,makeVaultDraft,typeNames,matchNames,type VaultDataset,type VaultDetail,type VaultItem,type VaultCopyField,type VaultDraft,type VaultKind} from './vault-item-model';

const types=[{id:'1',name:'登录',icon:KeyRound},{id:'3',name:'卡片',icon:CreditCard},{id:'4',name:'身份',icon:Contact},{id:'2',name:'安全笔记',icon:FileText},{id:'5',name:'SSH 密钥',icon:Terminal},{id:'api',name:'API 密钥',icon:ShieldCheck},{id:'totp',name:'2FA 验证',icon:Timer}];
const primary=[{id:'all',name:'全部项目',icon:LayoutGrid},{id:'favorite',name:'收藏',icon:Star}];
const library=[{id:'archive',name:'已归档',icon:Archive},{id:'trash',name:'废纸篓',icon:Trash2}];
const kinds:Record<string,VaultKind>={'1':'login','2':'note','3':'card','4':'identity','5':'ssh',api:'api',totp:'totp'};
const typeIcons:Record<number,typeof KeyRound>={1:KeyRound,2:FileText,3:CreditCard,4:Contact,5:Terminal};
const copyNames:Record<VaultCopyField,string>={username:'复制用户名',password:'复制密码',totp:'复制 2FA 验证码',cardNumber:'复制卡号',cardCode:'复制安全码',apiKey:'复制 API Key',sshPublicKey:'复制公钥',sshFingerprint:'复制指纹',notes:'复制备注'};
const empty:VaultDataset={items:[],folders:[],failures:0};
function NavGroup({title,rows,current,onSelect}:{title:string;rows:WorkspaceNavigationRow[];current:string;onSelect:(id:string)=>void}){
  const [open,setOpen]=useState(true);
  return <div className="grid"><WorkspaceAction type="button" className="workspace-nav-section vault-section-trigger flex items-center justify-between gap-2 text-start" aria-expanded={open} onClick={()=>setOpen(v=>!v)}>{title}{open?<ChevronDown className="size-3.5"/>:<ChevronRight className="size-3.5"/>}</WorkspaceAction>{open&&<WorkspaceNavigation label={title} rows={rows} current={current} onSelect={onSelect}/>}</div>;
}
function NewVaultMenu({busy,onCreate,onFolder,sidebar=false}:{busy:boolean;onCreate:(kind:VaultKind)=>void;onFolder:()=>void;sidebar?:boolean}){
  return <DropdownMenu><DropdownMenuTrigger render={<Button type="button" size={sidebar?'lg':'sm'} variant={sidebar?'outline':'default'} disabled={busy} className={sidebar?'justify-start w-full':undefined}/>}><Plus/>新建项目<ChevronDown className={sidebar?'ms-auto':undefined}/></DropdownMenuTrigger>
    <WorkspaceMenuContent align="start" className="w-44" aria-label="新建项目类型">{types.map(item=><WorkspaceMenuItem key={item.id} icon={item.icon} label={item.name} onClick={()=>onCreate(kinds[item.id])}/>)}
      <WorkspaceMenuItem icon={Folder} label="文件夹" onClick={onFolder}/></WorkspaceMenuContent>
  </DropdownMenu>;
}
function VaultFeedback({title,message,warning=false,onRefresh,busy=false}:{title:string;message:string;warning?:boolean;onRefresh?:()=>void;busy?:boolean}){
  const Icon=warning?TriangleAlert:CircleAlert;
  return <Alert variant={warning?'warning':'destructive'} role={warning?'status':'alert'}>
    <Icon className="size-4"/><AlertTitle>{title}</AlertTitle><AlertDescription>{message}</AlertDescription>
    {onRefresh&&<AlertAction><Button type="button" variant="outline" size="sm" disabled={busy} onClick={onRefresh}><RefreshCw/>刷新核对</Button></AlertAction>}
  </Alert>;
}
function SecretRow({title,value,secret=false}:{title:string;value?:string;secret?:boolean}){
  const [visible,setVisible]=useState(false);
  useLayoutEffect(()=>setVisible(false),[value]);
  if(!value)return null;
  const copy=()=>void navigator.clipboard.writeText(value).then(()=>notify.success({title:'已复制'}),()=>notify.error({title:'复制失败'}));
  return <div className="flex min-w-0 items-start justify-between gap-2 border-b py-2"><div className="min-w-0 flex-1"><small className="text-muted-foreground">{title}</small><p className="whitespace-pre-wrap break-all text-sm">{secret&&!visible?'••••••••':value}</p></div><div className="flex shrink-0 gap-1">
    {secret&&<Button type="button" variant="ghost" size="icon-sm" aria-label={visible?'隐藏'+title:'显示'+title} aria-pressed={visible} onClick={()=>setVisible(v=>!v)}>{visible?<EyeOff/>:<Eye/>}</Button>}
    <Button type="button" variant="ghost" size="icon-sm" aria-label={'复制'+title} onClick={copy}><Copy/></Button>
  </div></div>;
}
type TotpState={code:string;period:number;remaining:number};
function displayDate(value:string){const date=new Date(value);return Number.isNaN(date.getTime())?'—':date.toLocaleString();}
function DetailGroup({title,children}:{title:string;children:ReactNode}){return <section className="grid min-w-0 gap-1 pt-4"><h3 className="text-sm font-medium">{title}</h3>{children}</section>;}
function TotpRow({state}:{state?:TotpState}){
  if(!state)return <p className="py-3 text-sm text-muted-foreground">正在生成验证码…</p>;
  return <div className="flex items-center justify-between gap-2 border-b py-2"><div><p className="font-mono text-xl font-medium tabular-nums">{state.code}</p><small className="text-muted-foreground">{state.remaining}s 后更新</small></div><Button size="icon-sm" variant="ghost" aria-label="复制2FA 验证码" onClick={()=>void navigator.clipboard.writeText(state.code).then(()=>notify.success({title:'已复制'}),()=>notify.error({title:'复制失败'}))}><Copy/></Button></div>;
}
function DetailRows({detail,code,onShowTotp}:{detail:VaultDetail;code?:TotpState;onShowTotp:()=>void}){
  if(detail.restricted||detail.reprompt!==0)return <VaultFeedback warning title="项目受权限限制" message={detail.editRestriction??'该项目受权限或额外验证限制，不显示敏感字段。'}/>;
  const experimentalFields:Record<number,ReadonlyArray<readonly[string,string,boolean?]>>={
    6:[['bankName','银行名称'],['nameOnAccount','账户姓名'],['accountType','账户类型'],['accountNumber','账号',true],['routingNumber','路由号码',true],['branchNumber','分行编号',true],['pin','PIN',true],['swiftCode','SWIFT',true],['iban','IBAN',true],['bankContactPhone','银行联系电话']],
    7:[['firstName','名字'],['middleName','中间名'],['lastName','姓氏'],['dateOfBirth','出生日期',true],['licenseNumber','驾照编号',true],['issuingCountry','签发国家'],['issuingState','签发州 / 省'],['issueDate','签发日期'],['expirationDate','到期日期'],['issuingAuthority','签发机关'],['licenseClass','驾照类别']],
    8:[['surname','姓氏'],['givenName','名字'],['dateOfBirth','出生日期',true],['sex','性别'],['birthPlace','出生地'],['nationality','国籍'],['issuingCountry','签发国家'],['passportNumber','护照号码',true],['passportType','护照类型'],['nationalIdentificationNumber','国家身份号码',true],['issuingAuthority','签发机关'],['issueDate','签发日期'],['expirationDate','到期日期']]
  };
  const experimental=detail.type===6?detail.bankAccount:detail.type===7?detail.driversLicense:detail.type===8?detail.passport:undefined;
  return <>
    {detail.type===1&&<DetailGroup title="登录信息"><SecretRow title="用户名" value={detail.login?.username}/><SecretRow title="密码" value={detail.login?.password} secret/>
      {detail.login?.passwordRevisionDate&&<SecretRow title="密码更新时间" value={displayDate(detail.login.passwordRevisionDate)}/>}</DetailGroup>}
    {!!detail.login?.uris?.length&&<DetailGroup title="网站网址">{detail.login.uris.map((u,i)=><div key={'uri'+i}><SecretRow title={'网址 '+(i+1)} value={u.uri}/><p className="text-xs text-muted-foreground py-1">匹配规则：{matchNames.find(([id])=>id===(u.match==null?'default':String(u.match)))?.[1]??'未知'}</p></div>)}</DetailGroup>}
    {detail.type===1&&<DetailGroup title="自动填充设置"><p className="text-sm text-muted-foreground">页面加载时：{detail.login?.autofillOnPageLoad===undefined?'客户端默认':detail.login.autofillOnPageLoad?'允许':'禁止'}</p>{detail.login?.httpAuthenticationEnabled!==undefined&&<p className="text-sm text-muted-foreground">HTTP 认证：{detail.login.httpAuthenticationEnabled?'允许':'禁止'}</p>}</DetailGroup>}
    {detail.hasTotp&&<DetailGroup title="双重验证"><TotpRow state={code}/>{!detail.archivedDate&&!detail.deletedDate&&<Button size="sm" variant="ghost" className="justify-self-start" onClick={onShowTotp}>查看 2FA 验证码</Button>}</DetailGroup>}
    {detail.type===3&&<DetailGroup title="卡片信息">{cardFields.map(([k,label])=><SecretRow key={k} title={label} value={detail.card?.[k]} secret={['number','code'].includes(k)}/>)}</DetailGroup>}
    {detail.type===4&&<DetailGroup title="身份信息">{identityFields.map(([k,label])=><SecretRow key={k} title={label} value={detail.identity?.[k]} secret={['ssn','passportNumber','licenseNumber'].includes(k)}/>)}</DetailGroup>}
    {detail.type===5&&<DetailGroup title="SSH 密钥"><SecretRow title="公钥" value={detail.sshKey?.publicKey}/><SecretRow title="指纹" value={detail.sshKey?.fingerprint}/><SecretRow title="私钥" value={detail.sshKey?.privateKey} secret/></DetailGroup>}
    {detail.type>5&&<><p className="text-sm text-muted-foreground">此项目类型当前仅支持安全查看；创建与编辑需客户端实验功能验收。</p>{experimental&&<DetailGroup title={typeNames[detail.type]??'详情'}>{experimentalFields[detail.type]?.map(([key,label,secret])=><SecretRow key={key} title={label} value={experimental[key]} secret={secret}/>)}</DetailGroup>}</>}
    {!!detail.fields?.length&&<DetailGroup title="自定义字段">{detail.fields.map((f,i)=>f.type===3?<p key={i} className="border-b py-3 text-sm text-muted-foreground">{f.name||'链接字段'} · {f.linkedId===100?'关联用户名':f.linkedId===101?'关联密码':'关联项目内字段'}</p>:<SecretRow key={i} title={f.name||'自定义字段'} value={f.type===2?(f.value==='true'?'是':f.value==='false'?'否':f.value):f.value} secret={f.type!==0&&f.type!==2}/>)}</DetailGroup>}
    {detail.notes&&<DetailGroup title={detail.type===2&&!detail.hasApiKey?'安全笔记':'备注'}><SecretRow title={detail.type===2&&!detail.hasApiKey?'笔记内容':'备注'} value={detail.notes} secret/></DetailGroup>}
    <DetailGroup title="项目信息"><p className="text-xs text-muted-foreground">所有者：个人保险库</p><p className="text-xs text-muted-foreground">额外验证：未启用</p>{detail.creationDate&&<p className="text-xs text-muted-foreground">创建于：{displayDate(detail.creationDate)}</p>}{detail.revisionDate&&<p className="text-xs text-muted-foreground">更新于：{displayDate(detail.revisionDate)}</p>}</DetailGroup>
  </>;
}
type VaultError=Error&{conflict?:boolean;uncertain?:boolean;workerClosed?:boolean;status?:number};
export function NativeVaultPage({origin}:{origin:string}){
  const owner=useVaultwardenOwner(),worker=useRef<VaultClient|null>(null),generation=useRef(0),active=useRef(false),busyRef=useRef(false);
  const [mode,setMode]=useState<'login'|'locked'|'open'|'loading'>('loading');
  const iconSessionRef=useRef<VaultSiteIconSession|null>(null);
  const iconStore = useRef<VaultIconStore | null>(null);
  const lockAt = useRef(0);
  const [iconsReady, setIconsReady] = useState(false);
  const [iconSession,setIconSession]=useState<VaultSiteIconSession|null>(null);
  const [config,setConfig]=useState<VaultwardenConfigurationResponse|null>(null),[pin,setPin]=useState(''),[resetOpen,setResetOpen]=useState(false);
  const [configIssue, setConfigIssue] = useState<{ message: string; retry?: boolean } | null>(null);
  const [configAttempt, setConfigAttempt] = useState(0);
  const hasPin=Boolean(config?.hasPin);
  const unlockInput = useRef<HTMLInputElement>(null);
  const [data,setData]=useState(empty),[filter,setFilter]=useState('all'),[query,setQuery]=useState(''),[detail,setDetail]=useState<VaultDetail|null>(null);
  const [draft,setDraft]=useState<VaultDraft|null>(null),[editing,setEditing]=useState<string|null>(null),[conflict,setConflict]=useState(false);
  const [pendingReconcile,setPendingReconcile]=useState(false);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[codes,setCodes]=useState<Record<string,TotpState>>({});
  const targetTrash=useRef<string|null>(null),editingFromList=useRef(false);
  const [folderOpen,setFolderOpen]=useState(false),[folderName,setFolderName]=useState('');
  const [confirmTrash,setConfirmTrash]=useState(false),[confirmDiscard,setConfirmDiscard]=useState(false),[pane,setPane]=useState<'sidebar'|'main'>('main');
  const [readbackWarning,setReadbackWarning]=useState(''),[sort,setSort]=useState<'recent'|'name'>('recent');
  const [sidebarCollapsed,setSidebarCollapsed]=useWorkspaceSidebarCollapsed('getrich.vault.sidebar.collapsed');
  const { buckets, platforms, links } = useMemo(() => indexVaultItems(data.items), [data.items]);
  const platformRows = useMemo(() => Array.from(platforms.values(), group => ({
    id: 'platform:' + group.id,
    name: group.label,
    icon: ({ className }: { className?: string }) => (
      <VaultPlatformIcon group={group} iconSession={iconSession} fallback={KeyRound} className={className}/>
    ),
  })), [platforms, iconSession]);
  const filtered = useMemo(() => {
    const term = query.toLowerCase();
    const rows = buckets.get(filter) ?? [];
    const results = term
      ? rows.filter(item => [item.name, item.username, item.uri].some(value => value?.toLowerCase().includes(term)))
      : rows.slice();
    return results.sort((a, b) =>
      (sort === 'recent' && (b.revisionDate ?? '').localeCompare(a.revisionDate ?? '')) ||
      a.name.localeCompare(b.name));
  }, [buckets, filter, query, sort]);
  function stopIcons() {
    iconSessionRef.current?.close();
    iconSessionRef.current = null;
    setIconSession(null);
  }
  async function authorizeIcons(revalidate: boolean) {
    const current = worker.current;
    if (!current || Date.now() >= lockAt.current) throw Error();
    await (revalidate ? current.checkLifecycle() : current.pendingLifecycleCheck);
    if (current !== worker.current || Date.now() >= lockAt.current) throw Error();
  }
  function setRemoteIcons(enabled: boolean) {
    if (mode !== 'open' || !iconsReady) return;
    stopIcons();
    const store = iconStore.current;
    if (!enabled) {
      void store?.disable().catch(() => {
        if (iconStore.current === store) notify.error({ title: '本次已关闭图标，但未能清除本机设置。' });
      });
      return;
    }
    const session = new VaultSiteIconSession(origin, store, [], authorizeIcons);
    iconSessionRef.current = session;
    setIconSession(session);
    void store?.enable().catch(() => {
      if (iconSessionRef.current === session) notify.error({ title: '图标设置未能保存到本机。' });
    });
  }
  useEffect(() => {
    const client = worker.current;
    if (mode !== 'open' || !client) return;
    let cancelled = false;
    const scope = getMemoryCacheScope();
    const current = () => !cancelled && worker.current === client && scope === getMemoryCacheScope();
    void (async () => {
      try {
        const store = await VaultIconStore.connect(client, owner, () => { if (current()) stopIcons(); });
        if (!current()) { store.close(); return; }
        iconStore.current = store;
        const rows = await store.restore();
        if (current() && rows) {
          iconSessionRef.current = new VaultSiteIconSession(origin, store, rows, authorizeIcons);
          setIconSession(iconSessionRef.current);
        }
      } catch { /* Missing storage or invalid ciphertext never implies consent. */ }
      finally { if (current()) setIconsReady(true); }
    })();
    return () => {
      cancelled = true;
      iconStore.current?.close();
      iconStore.current = null;
    };
  }, [mode, owner, origin]);
  function clear(){generation.current++;stopIcons();setIconsReady(false);setPendingReconcile(false);setReadbackWarning('');setPin('');setResetOpen(false);setData(empty);setDetail(null);setDraft(null);setEditing(null);setConflict(false);setCodes({});setQuery('');targetTrash.current=null;editingFromList.current=false;setConfirmTrash(false);setConfirmDiscard(false);setFolderOpen(false);setFolderName('');}
  function watchWorker(w:VaultClient){w.bindLifecycle(origin,owner);w.onUnexpectedClose=reason=>{if(active.current&&worker.current===w)reset(true,reason+' 如有提交，请重新解锁后核对结果。');};return w;}
  function reset(lock=false,message=''){
    worker.current?.close();clear();worker.current=watchWorker(new VaultClient());setError(message);setMode(lock?'locked':'login');
  }
  useEffect(()=>{
    active.current=true;clear();setMode('loading');setError('');
    const handed=claimVaultHandoff(owner,origin),w=handed??new VaultClient();worker.current=watchWorker(w);const g=generation.current;
    // A fresh visit without a verified handoff always needs the PIN.
    try { sessionStorage.removeItem('getrich-vault-manual-lock:'+owner+'::'+origin); } catch {}
    if(!handed)setMode('login');
    else void w.rpc<VaultDataset>('list').then(result=>{
      if(active.current&&g===generation.current){setData(result);setMode('open');}
    },e=>{if(active.current&&g===generation.current){setMode('login');setError((e as VaultError)?.status===404?'':e instanceof Error?e.message:'保险库登录失败。');}});
    const onSessionClear=()=>reset(false);
    const onPageHide=()=>{worker.current?.close();clear();setMode('login');};
    window.addEventListener(VAULTWARDEN_SESSION_CLEAR,onSessionClear);window.addEventListener('pagehide',onPageHide);
    return()=>{active.current=false;generation.current++;iconSessionRef.current?.close();iconSessionRef.current=null;worker.current?.close();worker.current=null;window.removeEventListener(VAULTWARDEN_SESSION_CLEAR,onSessionClear);window.removeEventListener('pagehide',onPageHide);};
  },[owner,origin]);
  useEffect(() => {
    setConfig(null);
    setConfigIssue(null);
    if (mode === 'open' || mode === 'loading') return;
    const controller = new AbortController();
    setPin('');
    void getVaultwardenConfig(controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (!result.origin) {
        setConfigIssue({ message: '尚未配置保险库，请在「设置 → 服务连接 → Vaultwarden」完成配置。' });
      } else if (!result.enabled || result.origin !== origin) {
        setConfigIssue({ message: '保险库已停用或地址已变更，请刷新页面后重新进入。' });
      } else if (!result.hasPin) {
        setConfigIssue({ message: '请先在「设置 → 服务连接 → Vaultwarden」配置账号和解锁码。' });
      } else {
        setConfig(result);
      }
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      const status = (error as VaultError)?.status;
      if (status === 401) {
        setConfigIssue({ message: '登录已失效，请重新登录。' });
      } else if (status === 403) {
        setConfigIssue({ message: '当前无权访问保险库，请使用超级管理员账号并通过 HTTPS 访问。' });
      } else {
        setConfigIssue({ message: '暂时无法读取保险库配置，请检查网络后重试。', retry: true });
      }
    });
    return () => controller.abort();
  }, [mode, owner, origin, configAttempt]);
  useEffect(() => {
    // The field starts disabled. Respect any focus chosen while settings loaded.
    if (hasPin && document.activeElement === document.body) {
      unlockInput.current?.focus({ preventScroll: true });
    }
  }, [hasPin]);
  function rpc<T>(kind:string,...args:unknown[]):Promise<T>{
    return worker.current?worker.current.rpc<T>(kind,...args):Promise.reject(Object.assign(new Error('加密工作单元尚未启动'),{workerClosed:true}));
  }
  const perform=async(task:(g:number)=>Promise<void>)=>{
    if(busyRef.current)return;busyRef.current=true;setBusy(true);setError('');const g=generation.current;
    try{await task(g)}catch(e){if(active.current&&g===generation.current){
      const fault=e as VaultError;
      if(fault.workerClosed){reset(true,'保险库会话已中止。如有提交，请重新解锁后核对结果。');}
      else if(fault.uncertain){setPendingReconcile(true);setDraft(null);setEditing(null);setDetail(null);setFolderOpen(false);setFolderName('');setConflict(false);setError(fault.message);}
      else{setError(e instanceof Error?e.message:'操作未完成');if(fault.conflict)setConflict(true);}
    }}finally{busyRef.current=false;if(active.current)setBusy(false);}
  };
  async function authenticate(event:FormEvent<HTMLFormElement>){
    event.preventDefault();const pinValue=pin;setPin('');
    if(pinValue.length!==6||!hasPin)return;
    await perform(async g=>{
      const result=await rpc<VaultDataset>('autoLogin',origin,'',pinValue,true);
      if(active.current&&g===generation.current){setData(result);setMode('open');}
    });
  }

  function lock(){reset(true);}
  function logout(){reset(true);}
  useEffect(()=>{
    if(mode!=='open')return;
    const check=()=>{if(!document.hidden)void worker.current?.checkLifecycle().catch(()=>{});};
    const timer=setInterval(check,15_000);
    document.addEventListener('visibilitychange',check);
    return()=>{clearInterval(timer);document.removeEventListener('visibilitychange',check);};
  },[mode,origin]);
  useEffect(() => {
    if (mode !== 'open') return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      const remaining = lockAt.current - Date.now();
      if (remaining <= 0) lock();
      else timer = setTimeout(lock, remaining);
    };
    const resetIdle = () => {
      if (Date.now() < lockAt.current) lockAt.current = Date.now() + 5 * 60_000;
      schedule();
    };
    const visible = () => { if (!document.hidden) schedule(); };
    lockAt.current = Date.now() + 5 * 60_000;
    schedule();
    window.addEventListener('pointerdown', resetIdle);
    window.addEventListener('keydown', resetIdle);
    document.addEventListener('visibilitychange', visible);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', resetIdle);
      window.removeEventListener('keydown', resetIdle);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [mode]);
  useEffect(()=>{
    if(mode!=='open'||draft)return;
    const ids=filter==='totp'?(buckets.get('totp')??[]).map(i=>i.id):detail?.hasTotp?[detail.id]:[];
    setCodes({});if(!ids.length)return;let stopped=false,inflight=false,timer:ReturnType<typeof setInterval>;const g=generation.current;
    const poll=()=>{if(stopped||inflight||document.hidden)return;inflight=true;const list=document.querySelector('[aria-label=项目列表]');const rect=list?.closest('.workspace-split-scroll')?.getBoundingClientRect();const visibleIds=filter==='totp'&&rect?[...list!.querySelectorAll<HTMLElement>('[data-workspace-row]')].filter(row=>{const r=row.getBoundingClientRect();return r.bottom>rect.top&&r.top<rect.bottom;}).map(row=>row.dataset.workspaceRow).filter((id):id is string=>!!id&&ids.includes(id)).slice(0,100):ids;
      const requestIds=detail?.hasTotp&&!visibleIds.includes(detail.id)?[...visibleIds,detail.id]:visibleIds;
      void rpc<Record<string,TotpState>>('totpBatch',requestIds).then(result=>{if(!stopped&&g===generation.current)setCodes(result);},(e:VaultError)=>{if(!stopped&&g===generation.current){setCodes({});if(e.workerClosed)reset(true,'保险库会话已中止。');}}).finally(()=>{inflight=false;});};poll();timer=setInterval(poll,1000);
    const visibility=()=>{if(document.hidden)setCodes({});else poll();};document.addEventListener('visibilitychange',visibility);
    return()=>{stopped=true;clearInterval(timer);document.removeEventListener('visibilitychange',visibility);};
  },[mode,filter,buckets,detail?.id,detail?.hasTotp,draft]);
  const fresh=async(g:number,selected?:string)=>{
    const next=await rpc<VaultDataset>('list');if(!active.current||g!==generation.current)return;setData(next);setDetail(null);setPendingReconcile(false);setReadbackWarning('');
    if(selected&&next.items.some(i=>i.id===selected)){const current=await rpc<VaultDetail>('detail',selected);if(g===generation.current){setDetail(current);if(!vaultCategories(current).includes(filter))setFilter(current.deletedDate?'trash':current.archivedDate?'archive':'all');}}
  };
  const select=(id:string)=>{if(busyRef.current||draft)return;setDetail(null);void perform(async g=>{const d=await rpc<VaultDetail>('detail',id);if(g===generation.current)setDetail(d);});};
  function closeDetail(){
    if(busyRef.current)return;
    const id=detail?.id;setDetail(null);
    if(id)requestAnimationFrame(()=>{const row=[...document.querySelectorAll<HTMLElement>('[aria-label="项目列表"] [data-workspace-row]')].find(e=>e.dataset.workspaceRow===id);row?.querySelector<HTMLButtonElement>('button[data-vault-row-button]')?.focus({preventScroll:true});});
  }
  function edit(item=detail,fromList=false){if(!item?.canEdit||busyRef.current||pendingReconcile)return;void perform(async g=>{const d=await rpc<VaultDetail>('beginEdit',item.id);if(g===generation.current){editingFromList.current=fromList;setDetail(d);setDraft(makeVaultDraft(d));setEditing(d.id);setConflict(false);}});}
  function create(kind:VaultKind){if(busyRef.current||draft||pendingReconcile)return;editingFromList.current=false;const next=makeVaultDraft(undefined,kind,filter.startsWith('folder:')&&filter!=='folder:none'?filter.slice(7):'');setDraft({...next,favorite:filter==='favorite',archived:filter==='archive'});setEditing(null);setConflict(false);}
  function generatePassword(){if(!draft)return;void perform(async g=>{const password=await rpc<string>('generatePassword');if(g===generation.current)setDraft(d=>d?{...d,password}:null);});}
  function cancel(){if(!busyRef.current)setConfirmDiscard(true);}
  function submit(){
    if(!draft||conflict||pendingReconcile||!draft.name.trim())return;void perform(async g=>{
      const r=editing?await rpc<{id:string}>('save',editing,draft):await rpc<{id:string}>('create',draft);
      if(g!==generation.current)return;const fromList=editingFromList.current;editingFromList.current=false;setDraft(null);setEditing(null);setConflict(false);setDetail(null);notify.success({title:'已保存'});
      try{await fresh(g,fromList?undefined:r.id);}catch(e){if((e as VaultError).workerClosed)throw e;setReadbackWarning('项目已保存，但读取最新数据失败，请刷新。');}
    });
  }
  const reloadConflict=()=>{if(!editing)return;void perform(async g=>{await fresh(g);const d=await rpc<VaultDetail>('beginEdit',editing);if(g===generation.current){setDraft(makeVaultDraft(d));setDetail(d);setConflict(false);}});};
  const addFolder=(name:string)=>{if(pendingReconcile)return;void perform(async g=>{const folder=await rpc<{id:string}>('createFolder',name);if(g!==generation.current)return;notify.success({title:'文件夹已创建'});try{const next=await rpc<VaultDataset>('list');if(g===generation.current){setData(next);setReadbackWarning('');setDraft(current=>current?{...current,folderId:folder.id}:null);}}catch(e){if((e as VaultError).workerClosed)throw e;setReadbackWarning('文件夹已创建，请刷新后选择。');}});};
  const toggleMetadata=(field:'favorite'|'archived',value:boolean,item=detail,fromList=false)=>{if(!item?.canEdit||busyRef.current||pendingReconcile)return;const id=item.id;void perform(async g=>{await rpc('metadata',id,field,value);if(g!==generation.current)return;setDetail(null);notify.success({title:field==='favorite'?(value?'已收藏':'已取消收藏'):(value?'已归档':'已取消归档')});try{await fresh(g,fromList?undefined:id);}catch(e){if((e as VaultError).workerClosed)throw e;setReadbackWarning('项目状态已保存，刷新失败，请重新刷新。');}});};
  const trash=(item=detail)=>{if(!item?.canTrash||busyRef.current||pendingReconcile)return;if(!item.deletedDate){targetTrash.current=item.id;setConfirmTrash(true);return;}void perform(async g=>{await rpc('restore',item.id);setDetail(null);notify.success({title:'项目已恢复'});try{await fresh(g);}catch(e){if((e as VaultError).workerClosed)throw e;setReadbackWarning('项目已恢复，刷新失败，请重新刷新。');}});};
  const confirmDelete=()=>{setConfirmTrash(false);const id=targetTrash.current;targetTrash.current=null;if(!id||pendingReconcile)return;void perform(async g=>{await rpc('trash',id);setDetail(null);notify.success({title:'已移到废纸篓'});try{await fresh(g);}catch(e){if((e as VaultError).workerClosed)throw e;setReadbackWarning('项目已移到废纸篓，刷新失败，请重新刷新。');}});};
  function createFolderOnly(){if(!folderName.trim()||busyRef.current||pendingReconcile)return;void perform(async g=>{const folder=await rpc<{id:string}>('createFolder',folderName.trim());if(g!==generation.current)return;setFolderOpen(false);setFolderName('');notify.success({title:'文件夹已创建'});try{await fresh(g);if(g===generation.current)setFilter('folder:'+folder.id);}catch(e){if((e as VaultError).workerClosed)throw e;setReadbackWarning('文件夹已创建，刷新失败，请重新刷新。');}});}
  const copyItem=(item:VaultItem,field:VaultCopyField)=>void perform(async g=>{const value=await rpc<string>('copyValue',item.id,field);if(g!==generation.current)return;try{await navigator.clipboard.writeText(value);notify.success({title:'已复制'});}catch{notify.error({title:'复制失败'});}});
  const rowActions=(item:VaultItem)=>{
    const website=links.get(item)?.website;
    return <div className="vault-row-actions flex shrink-0 items-center gap-1">
      {website&&<Tooltip><TooltipTrigger render={<Button type="button" variant="ghost" size="icon-sm" disabled={busy}/>} aria-label="打开网站" onClick={()=>void desktopPlatform.openExternalUrl(website).catch(()=>notify.error({title:'无法打开网站'}))}><ExternalLink/></TooltipTrigger><TooltipContent>打开网站</TooltipContent></Tooltip>}
      {!!item.copyFields?.length&&<DropdownMenu><Tooltip><TooltipTrigger render={<DropdownMenuTrigger render={<Button type="button" variant="ghost" size="icon-sm" disabled={busy}/>} />} aria-label="复制"><Copy/></TooltipTrigger><TooltipContent>复制</TooltipContent></Tooltip><WorkspaceMenuContent align="end" className="w-44" aria-label="复制项目字段">{item.copyFields.map(field=><WorkspaceMenuItem key={field} icon={Copy} label={copyNames[field]} onClick={()=>copyItem(item,field)}/>)}</WorkspaceMenuContent></DropdownMenu>}
      <DropdownMenu><Tooltip><TooltipTrigger render={<DropdownMenuTrigger render={<Button type="button" variant="ghost" size="icon-sm" disabled={busy}/>} />} aria-label="项目更多操作"><EllipsisVertical/></TooltipTrigger><TooltipContent>更多操作</TooltipContent></Tooltip><WorkspaceMenuContent align="end" className="w-44" aria-label="列表项目操作"><WorkspaceMenuItem icon={Pencil} label="编辑" disabled={pendingReconcile||!item.canEdit||!!item.deletedDate} onClick={()=>edit(item,true)}/>{item.canEdit&&!item.deletedDate&&<><WorkspaceMenuItem icon={Star} label={item.favorite?'取消收藏':'收藏'} disabled={pendingReconcile} onClick={()=>toggleMetadata('favorite',!item.favorite,item,true)}/><WorkspaceMenuItem icon={Archive} label={item.archivedDate?'取消归档':'归档'} disabled={pendingReconcile} onClick={()=>toggleMetadata('archived',!item.archivedDate,item,true)}/></>}{item.canTrash&&<WorkspaceMenuItem icon={item.deletedDate?Archive:Trash2} label={item.deletedDate?'恢复':'移到废纸篓'} variant={item.deletedDate?undefined:'destructive'} disabled={pendingReconcile} onClick={()=>trash(item)}/>}</WorkspaceMenuContent></DropdownMenu>
    </div>;
  };
  if(mode==='loading')return <PageLoading label="正在解锁保险库" />;
  if(mode!=='open')return <div className="flex min-h-0 flex-1 items-center justify-center p-4"><section className="flex w-full max-w-xs flex-col gap-4 rounded-xl border bg-background p-6">
    <div className="flex flex-col items-center gap-2 text-center"><LockKeyhole className="size-7 text-muted-foreground" aria-hidden="true"/><h1 className="text-lg font-medium">密码保险库</h1></div>
    {configIssue ? (
      <VaultFeedback
        title="无法解锁"
        message={configIssue.message}
        onRefresh={configIssue.retry ? () => setConfigAttempt(attempt => attempt + 1) : undefined}
      />
    ) : (
      <form onSubmit={event=>void authenticate(event)} className="flex flex-col gap-3" aria-busy={!config || busy}>
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <label htmlFor="vault-unlock-code">输入 6 位解锁码</label>
          {hasPin&&<Button type="button" variant="ghost" size="sm" className="h-auto px-0 text-xs" disabled={busy||!config?.hasPassword} onClick={()=>setResetOpen(true)}>找回解锁码</Button>}
        </div>
        <VaultUnlockCodeInput ref={unlockInput} id="vault-unlock-code" label="保险库解锁码" value={pin} onChange={setPin} disabled={busy||!hasPin}/>
        <Button type="submit" disabled={busy||!hasPin||pin.length!==6}>
          {!config ? <><Spinner aria-hidden="true"/>正在读取配置…</> : busy ? <><Spinner aria-hidden="true"/>正在验证…</> : '解锁保险库'}
        </Button>
      </form>
    )}
    {resetOpen&&config?.revision&&config.origin&&<VaultPinResetDialog title={hasPin?'找回解锁码':'设置解锁码'} initialEmail={config.vaultEmail??''} close={()=>setResetOpen(false)}
      onReset={async(email,password,newPin,signal)=>{
        const {resetVaultwardenPin}=await import('@/services/integrations/vaultwarden-session');
        const result=await resetVaultwardenPin<VaultwardenConfigurationResponse>(owner,origin,config.revision!,email,password,newPin,signal);
        if(active.current&&!signal.aborted){setConfig(result);setPin('');setError('');}
      }}/>}
    {error&&<VaultFeedback title="保险库登录未完成" message={error}/>}</section></div>;
  const nav=(rows:{id:string;name:string;icon:WorkspaceNavigationRow['icon']}[]):WorkspaceNavigationRow[]=>rows.map(row=>{
    const count=buckets.get(row.id)?.length ?? 0;
    return {...row,compact:true,disabled:busy,trailing:count>0?<WorkspaceNavigationCount>{count}</WorkspaceNavigationCount>:null};
  });
  const folderRows=[{id:'folder:none',name:'无文件夹',icon:Folder},...data.folders.map(f=>({id:'folder:'+f.id,name:f.name,icon:Folder}))];
  const setCategory=(id:string)=>{if(busyRef.current||draft)return;setFilter(id);setDetail(null);setPane('main');};
  const currentName=[...primary,...types,...library,...folderRows,...platformRows].find(g=>g.id===filter)?.name??'项目';
  return <><WorkspaceSplit narrow="switch" activePane={pane} sheetEdges="start end">
    {!sidebarCollapsed&&<WorkspaceSplitSidebar className="workspace-split-scroll vault-sidebar" aria-label="密码保险库分类">
      <header className="workspace-split-toolbar workspace-pane-header workspace-sidebar-header">
        <h2 className="text-sm font-semibold">保险箱</h2>
        <WorkspaceSidebarToggleButton collapsed={false} onToggle={()=>setSidebarCollapsed(true)}/>
      </header>
      <div className="vault-sidebar-controls"><NewVaultMenu sidebar busy={busy||pendingReconcile} onCreate={create} onFolder={()=>{setFolderName('');setFolderOpen(true);}}/>
      <WorkspaceSearch appearance="surface" aria-label="搜索保险库" placeholder="搜索项目…" value={query} onChange={e=>{setQuery(e.target.value);setPane('main');setDetail(null);}} disabled={busy}/></div>
      <WorkspaceNavigation label="保险库导航" rows={nav(primary)} current={filter} onSelect={setCategory}/>
      <NavGroup title="分类" rows={nav(types)} current={filter} onSelect={setCategory}/>
      <NavGroup title="文件夹" rows={nav(folderRows)} current={filter} onSelect={setCategory}/>
      {platformRows.length>0&&<NavGroup title="平台" rows={nav(platformRows)} current={filter} onSelect={setCategory}/>}
      <NavGroup title="资料库" rows={nav(library)} current={filter} onSelect={setCategory}/>
      <div className="grid gap-1 px-2 py-2">
        <label className="flex items-center justify-between gap-2" htmlFor="vault-remote-icons">
          远程网站图标
          <Switch id="vault-remote-icons" aria-label="远程网站图标" aria-describedby="vault-remote-icons-description" disabled={!iconsReady} checked={Boolean(iconSession)} onCheckedChange={setRemoteIcons}/>
        </label>
        <small id="vault-remote-icons-description" className="text-muted-foreground">开启后，网站域名会发送给保险库服务。{iconsReady && !iconStore.current ? '仅本次解锁有效。' : '图标和设置在本机加密保存。'}</small>
      </div>
      <div className="mt-auto flex flex-col items-start gap-1 border-t pt-2"><Button variant="ghost" onClick={lock}><LockKeyhole/>锁定保险库</Button><Button variant="ghost" onClick={logout}>退出登录</Button></div>
    </WorkspaceSplitSidebar>}
    <WorkspaceSplitMain aria-label="密码保险库">
      <header className="workspace-split-toolbar workspace-pane-header">
        <div className="flex min-w-0 items-center gap-1.5">
          {sidebarCollapsed&&<WorkspaceSidebarToggleButton collapsed onToggle={()=>setSidebarCollapsed(false)}/>}
          <Button variant="ghost" size="icon-sm" data-workspace-back aria-label="返回分类" onClick={()=>setPane('sidebar')}><ArrowLeft/></Button>
          <h1 className="truncate text-sm font-semibold">{currentName}</h1>
          <small className="truncate text-xs text-muted-foreground">真实数据 · {filtered.length} 项{data.failures?' · '+data.failures+' 项解密失败':''}</small>
        </div>
        <div className="flex shrink-0 items-center gap-1.5"><VaultOfficialWebLink origin={origin}/><Button size="xs" variant="outline" disabled={busy} onClick={()=>void perform(g=>fresh(g,detail?.id))}><RefreshCw/>刷新</Button><NewVaultMenu busy={busy||pendingReconcile} onCreate={create} onFolder={()=>{setFolderName('');setFolderOpen(true);}}/></div>
      </header>
      <div className="workspace-pane-inset workspace-split-scroll workspace-scroll-no-gutter">
        <div className="workspace-content-width" data-content-width="settings">
        {pendingReconcile&&<div className="p-2"><VaultFeedback warning title="写入结果待确认" message={'上次写入结果待确认。请先刷新并核对列表，再执行写入操作。'+(error&&!error.includes('结果待确认')?' 刷新未完成：'+error:'')} onRefresh={()=>void perform(g=>fresh(g))} busy={busy}/></div>}
        {!pendingReconcile&&readbackWarning&&!detail&&!draft&&!folderOpen&&<div className="p-2"><VaultFeedback warning title="已写入，等待重新读取" message={readbackWarning} onRefresh={()=>void perform(g=>fresh(g))} busy={busy}/></div>}
        {!pendingReconcile&&error&&!detail&&!draft&&!folderOpen&&<div className="p-2"><VaultFeedback title="操作未完成" message={error}/></div>}
          <section className="vault-list-pane" aria-label="项目列表">
            <WorkspaceListHeader actions={<DropdownMenu><DropdownMenuTrigger render={<Button type="button" variant="ghost" size="sm" />} aria-label="排序">{sort==='recent'?'最近更新':'名称'}<ChevronDown aria-hidden="true"/></DropdownMenuTrigger><WorkspaceMenuContent align="end" className="w-36" aria-label="排序方式"><DropdownMenuRadioGroup value={sort} onValueChange={(v:string)=>{if(v==='recent'||v==='name')setSort(v);}}><WorkspaceMenuItem kind="radio" value="recent" label="最近更新" closeOnClick/><WorkspaceMenuItem kind="radio" value="name" label="名称" closeOnClick/></DropdownMenuRadioGroup></WorkspaceMenuContent></DropdownMenu>}>{filtered.length} 项</WorkspaceListHeader>
            <div className="workspace-row-list">
            {filtered.map(i=>{const Icon=typeIcons[i.type]??FileText;return <div key={i.id} className="vault-list-row flex min-w-0 items-center" data-workspace-row={i.id} data-disabled={busy?'':undefined} aria-current={detail?.id===i.id?'true':undefined}><WorkspaceAction data-vault-row-button="" aria-current={detail?.id===i.id?'true':undefined} className="vault-item-row flex min-w-0 flex-1 items-center text-start" disabled={busy} onClick={()=>select(i.id)} aria-label={i.name}>
              <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted"><VaultPlatformIcon group={links.get(i)?.platform} iconHost={links.get(i)?.iconHost} iconSession={iconSession} fallback={Icon}/></span><span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{i.name}</span><small className="block truncate text-xs text-muted-foreground">{i.username||i.uri||typeNames[i.type]||'项目'}</small></span>{filter==='totp'&&<strong className="font-mono text-lg">{codes[i.id]?.code??'——'}</strong>}{i.favorite&&<Star className="size-4"/>}
            </WorkspaceAction>{rowActions(i)}{filter!=='totp'&&<small className="vault-type-tag">{i.hasApiKey?'API 密钥':i.hasTotp&&i.type===1?'双重验证':typeNames[i.type]??'项目'}</small>}</div>})}{!filtered.length&&<p className="p-4 text-center text-sm text-muted-foreground">没有匹配的项目</p>}</div>
          </section>
        </div>
      </div>
    </WorkspaceSplitMain>
  </WorkspaceSplit>
    <Dialog open={!!detail&&!draft} onOpenChange={(open:boolean)=>{if(!open)closeDetail();}}>
      <WorkspaceDialogContent width="wide" className="vault-detail-dialog flex flex-col gap-0 overflow-hidden" bodyLayout="flush" closeDisabled={busy} instant>
        <DialogHeader><DialogTitle>项目详情</DialogTitle></DialogHeader>
        {error&&<div className="px-4 pt-2"><VaultFeedback title="操作未完成" message={error}/></div>}{readbackWarning&&<div className="px-4 pt-2"><VaultFeedback warning title="已写入，等待重新读取" message={readbackWarning}/></div>}
        {detail&&!draft&&<ScrollArea className="vault-dialog-scroll">
          <section className="vault-detail-pane" aria-label="项目详情">
            {detail?<div className="grid min-w-0 gap-2"><div className="vault-detail-heading"><div className="flex min-w-0 flex-1 items-center gap-3"><span className="flex size-11 shrink-0 items-center justify-center rounded-md border bg-muted"><VaultPlatformIcon item={detail} iconSession={iconSession} fallback={typeIcons[detail.type]??FileText}/></span><div className="min-w-0"><h2 className="text-(length:--font-size-heading) font-medium break-all">{detail.name}</h2><small className="text-muted-foreground">{typeNames[detail.type]??'项目'}{detail.folderId&&data.folders.find(f=>f.id===detail.folderId)?' · '+data.folders.find(f=>f.id===detail.folderId)?.name:''}</small></div></div><div className="flex shrink-0 items-center gap-1"><DropdownMenu><DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" disabled={busy} />} aria-label="项目更多操作"><EllipsisVertical/></DropdownMenuTrigger><WorkspaceMenuContent align="end" className="w-44" aria-label="项目操作"><WorkspaceMenuItem icon={Pencil} label="编辑" disabled={pendingReconcile||!detail.canEdit||!!detail.deletedDate} onClick={()=>edit()}/>{detail.canEdit&&!detail.deletedDate&&<><WorkspaceMenuItem icon={Star} label={detail.favorite?'取消收藏':'收藏'} disabled={pendingReconcile} onClick={()=>toggleMetadata('favorite',!detail.favorite)}/><WorkspaceMenuItem icon={Archive} label={detail.archivedDate?'取消归档':'归档'} disabled={pendingReconcile} onClick={()=>toggleMetadata('archived',!detail.archivedDate)}/></>}{detail.canTrash&&<WorkspaceMenuItem icon={detail.deletedDate?Archive:Trash2} label={detail.deletedDate?'恢复':'移到废纸篓'} variant={detail.deletedDate?undefined:'destructive'} disabled={pendingReconcile} onClick={()=>trash()}/>}</WorkspaceMenuContent></DropdownMenu></div></div>{!detail.canEdit&&!detail.restricted&&<VaultFeedback warning title="只读项目" message={detail.editRestriction??'当前项目暂不支持安全编辑。'}/>}<DetailRows key={detail.id} detail={detail} code={codes[detail.id]} onShowTotp={()=>{setFilter('totp');setPane('main');setDetail(null);}}/></div>:null}
          </section>

        </ScrollArea>}
      </WorkspaceDialogContent>
    </Dialog>
    <Dialog open={!!draft} onOpenChange={(open:boolean)=>{if(!open)cancel();}}>
      <WorkspaceDialogContent width="wide" className="flex max-h-[80svh] flex-col gap-0 overflow-hidden vault-editor-dialog" bodyLayout="flush" closeDisabled={busy}>
        <DialogHeader><DialogTitle>{editing?'编辑项目':'新建项目'}</DialogTitle></DialogHeader>
        {error&&<div className="px-4 pt-2"><VaultFeedback title="操作未完成" message={error}/></div>}{readbackWarning&&<div className="px-4 pt-2"><VaultFeedback warning title="已写入，等待重新读取" message={readbackWarning}/></div>}
        {draft&&<div className="flex min-h-0 flex-1 flex-col overflow-hidden"><VaultItemForm draft={draft} update={patch=>{if(!busyRef.current)setDraft(x=>x?{...x,...patch}:null);}} editing={!!editing} detail={detail} folders={data.folders} busy={busy} conflict={conflict} onSubmit={submit} onCancel={cancel} onReload={reloadConflict} onCreateFolder={addFolder} onGeneratePassword={generatePassword}/></div>}
      </WorkspaceDialogContent>
    </Dialog>
    <Dialog open={folderOpen} onOpenChange={(open:boolean)=>{if(!open&&!busyRef.current){setFolderOpen(false);setFolderName('');}}}>
      <WorkspaceDialogContent width="wide" bodyLayout="flush" closeDisabled={busy} className="flex flex-col gap-0 overflow-hidden">
        <DialogHeader><DialogTitle>新建文件夹</DialogTitle></DialogHeader>
        <form className="flex min-w-0 flex-col gap-4 p-5" onSubmit={e=>{e.preventDefault();createFolderOnly();}}>
          <label className="flex flex-col gap-2 text-sm">文件夹名称<WorkspaceInput appearance="surface" name="vaultFolderName" required value={folderName} disabled={busy} onChange={e=>setFolderName(e.target.value)}/></label>
          {error&&<VaultFeedback title="操作未完成" message={error}/>}
          <div className="flex justify-end gap-2"><Button type="button" variant="ghost" disabled={busy} onClick={()=>{setFolderOpen(false);setFolderName('');}}>取消</Button><Button type="submit" disabled={busy||!folderName.trim()}>创建</Button></div>
        </form>
      </WorkspaceDialogContent>
    </Dialog>
    <AlertDialog open={confirmTrash} onOpenChange={setConfirmTrash}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>移到废纸篓</AlertDialogTitle><AlertDialogDescription>此操作可以在废纸篓恢复。确定移动该项目吗？</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction variant="destructive" onClick={confirmDelete}>确认移动</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
    <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>放弃未保存的编辑？</AlertDialogTitle><AlertDialogDescription>未提交的内容将被清除，不会保存到保险库。</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>继续编辑</AlertDialogCancel><AlertDialogAction variant="destructive" onClick={()=>{setConfirmDiscard(false);setDraft(null);setEditing(null);setConflict(false);if(editingFromList.current){setDetail(null);editingFromList.current=false;}}}>放弃</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </>;
}
