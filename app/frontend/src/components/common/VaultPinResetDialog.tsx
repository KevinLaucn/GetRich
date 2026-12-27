import { useEffect, useId, useRef, useState } from 'react';
import { Modal } from '@/components/common/Modal';
import { WorkspaceSecretInput } from '@/components/common/WorkspaceSecretInput';
import { VaultUnlockCodeInput } from '@/components/common/VaultUnlockCodeInput';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DialogFooter } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';

export function VaultPinResetDialog({title,initialEmail,close,onReset}:{
  title:string; initialEmail:string; close:()=>void;
  onReset:(email:string,password:string,pin:string,signal:AbortSignal)=>Promise<void>;
}) {
  const [email,setEmail]=useState(initialEmail),[password,setPassword]=useState(''),[pin,setPin]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const controller=useRef<AbortController|null>(null);
  const form=useId(),emailId=useId(),passwordId=useId(),pinId=useId();
  useEffect(()=>()=>controller.current?.abort(),[]);
  const dismiss=()=>{controller.current?.abort();setPassword('');setPin('');close();};
  return <Modal title={title} close={dismiss} width="default" footer={<DialogFooter>
    <Button variant="outline" type="button" onClick={dismiss}>取消</Button>
    <Button type="submit" form={form} disabled={busy||!email.trim()||!password||pin.length!==6}>{busy&&<Spinner/>}确认重置</Button>
  </DialogFooter>}>
    <form id={form} className="grid min-w-0 gap-4" onSubmit={async event=>{
      event.preventDefault();
      if(busy||!email.trim()||!password||pin.length!==6)return;
      const secret=password,code=pin;setPassword('');setPin('');setBusy(true);setError('');
      const request=new AbortController();controller.current=request;
      try{await onReset(email.trim(),secret,code,request.signal);if(!request.signal.aborted)close();}
      catch(e){if(!request.signal.aborted)setError(e instanceof Error?e.message:'保险库验证失败，请重试。');}
      finally{if(!request.signal.aborted)setBusy(false);}
    }}>
      <p className="text-xs text-muted-foreground">验证 Vaultwarden 账号后重置解锁码。</p>
      <label htmlFor={emailId} className="grid min-w-0 gap-1.5 text-sm">Vaultwarden 邮箱
        <Input id={emailId} type="email" autoComplete="username" value={email} disabled={busy} onChange={e=>setEmail(e.target.value)}/>
      </label>
      <label htmlFor={passwordId} className="grid min-w-0 gap-1.5 text-sm">Vaultwarden 主密码
        <WorkspaceSecretInput id={passwordId} label="Vaultwarden 主密码" autoComplete="current-password" value={password} disabled={busy} onChange={setPassword}/>
      </label>
      <label htmlFor={pinId} className="grid min-w-0 gap-1.5 text-sm">新解锁码
        <VaultUnlockCodeInput id={pinId} label="新解锁码" value={pin} disabled={busy} onChange={setPin}/>
      </label>
      {error&&<p role="alert" className="text-sm text-destructive">{error}</p>}
    </form>
  </Modal>;
}
