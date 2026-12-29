import { VaultUnlockCodeInput } from '@/components/common/VaultUnlockCodeInput';
import { useEffect, useRef, useState } from 'react';
import { VaultPinResetDialog } from '@/components/common/VaultPinResetDialog';
import { Modal } from '@/components/common/Modal';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { DialogFooter } from '@/components/ui/dialog';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame';
import { Alert, AlertDescription } from '@/components/reui/alert';
import { CircleAlert, CircleCheck, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Spinner } from '@/components/ui/spinner';
import { Skeleton } from '@/components/ui/skeleton';
import { notify } from '@/components/common/notifications';
import { IntegrationDialogIdentity, IntegrationSecretInput, integrationDialogFooter, integrationInputGroup } from './integration-dialog-chrome';
import { VaultwardenClientLinks } from './VaultwardenClientLinks';
import { refreshIntegrationAfterWrite } from '@/services/integrations/connection-state';
import { getVaultwardenConfig, saveVaultwardenConfig, testVaultwardenConfig } from '@/services/integrations/vaultwarden';
import { useVaultwardenOwner, VaultwardenChangeEvent, VAULTWARDEN_SESSION_CLEAR, publishVaultwardenChange } from '@/services/integrations/vaultwarden-capability';
import { nativeVaultAvailable } from '@/services/integrations/vault-native-availability';
import type { VaultClient } from '@/services/integrations/vaultwarden-session';
import type { VaultwardenConfigurationResponse } from '@/services/http-client';

const errorText = (error: unknown): string => {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
  if (code === 'integration_changed') return '配置已在其他窗口修改，请关闭后重新打开。';
  if (code === 'invalid_url') return '请填写有效的公网 HTTPS 服务地址（标准端口，根地址或 /vault）。';
  if (code === 'forbidden_outbound_target') return '域名解析到内网、回环或保留地址，安全检查已阻止连接。请检查 DNS 与代理的 Fake-IP 设置。';
  if (code === 'dns_resolution_failed') return '无法解析服务域名，请检查 DNS 后重试。';
  if (code === 'vaultwarden_invalid_response') return '服务响应不符合 Vaultwarden 协议，请核对公开域名和反向代理配置。';
  return '无法完成连接操作，请检查服务和网络后重试。';
};

export function VaultwardenSettingsDialog({ close }: { close: () => void }) {
  const [config, setConfig] = useState<VaultwardenConfigurationResponse | null>(null);
  const [origin, setOrigin] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [testedVersion, setTestedVersion] = useState('');
  const loading = !config && !error;
  const owner=useVaultwardenOwner();
  const native=nativeVaultAvailable(origin);
  const [accountVerified,setAccountVerified]=useState(false);
  const [vaultEmail,setVaultEmail]=useState('');
  const [masterPassword,setMasterPassword]=useState('');
  const [pin,setPin]=useState('');
  const [resetOpen,setResetOpen]=useState(false);
  const candidate=useRef<VaultClient|null>(null);
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
  const alive=useRef(true);
  const discard=()=>{clearTimeout(timer.current);candidate.current?.close();candidate.current=null;if(alive.current)setAccountVerified(false);};
  useEffect(()=>{
    alive.current=true;
    const onClear=()=>{discard();setPin('');setMasterPassword('');setResetOpen(false);};
    window.addEventListener(VAULTWARDEN_SESSION_CLEAR,onClear);
    return()=>{alive.current=false;window.removeEventListener(VAULTWARDEN_SESSION_CLEAR,onClear);discard();};
  },[owner]);
  const takeCredentials=()=>{
    const email=vaultEmail.trim(),secret=masterPassword;
    setMasterPassword('');
    return {email,secret};
  };
  const verifyAccount=async(address:string,credentials:{email:string;secret:string})=>{
    if(candidate.current&&accountVerified)return candidate.current;
    if(!credentials.email||!credentials.secret)throw new Error('请填写 Vaultwarden 邮箱与主密码。');
    discard();
    const {VaultClient}=await import('@/services/integrations/vaultwarden-session');
    if(!alive.current)throw new Error('保险库验证已取消。');
    const c=new VaultClient();candidate.current=c;
    try{
      const login=c.rpc('loginVerified',address,credentials.email,credentials.secret);credentials.secret='';
      await login;
      if(!alive.current||candidate.current!==c)throw new Error('保险库验证已取消。');
      setAccountVerified(true);
      timer.current=setTimeout(discard,60_000);
      return c;
    }catch(error){discard();throw error;}
  };
  const loginError=(e:unknown)=>e instanceof Error&&/^(请填写|保险库|无法|当前|账号|验证|会话|加密)/.test(e.message)?e.message:'无法完成账号验证，请检查网络与保险库服务。';

  useEffect(() => {
    const controller = new AbortController();
    void getVaultwardenConfig(controller.signal).then((value) => {
      if (controller.signal.aborted) return;
      setConfig(value);
      setOrigin(value.origin ?? '');
      setEnabled(value.enabled);
      setVaultEmail(value.vaultEmail??'');
    }, (error) => { if (!controller.signal.aborted) setError(errorText(error)); });
    return () => controller.abort();
  }, []);

  const test = async () => {
    setBusy('test'); setTestedVersion(''); setError('');
    const credentials=takeCredentials();
    try {
      const result = await testVaultwardenConfig(origin.trim());
      if(!alive.current)return;
      setTestedVersion(result.version);
      if(native&&enabled&&(credentials.secret||accountVerified)){
        try{await verifyAccount(result.origin,credentials);}catch(error){setError(loginError(error));}
      }
    } catch (error) { setError(errorText(error)); }
    finally { credentials.secret='';setBusy(null); }
  };
  const sameIdentity=Boolean(config?.hasPassword&&config.origin?.replace(/\/$/,'')===origin.trim().replace(/\/$/,'')&&config.vaultEmail?.toLowerCase()===vaultEmail.trim().toLowerCase());
  const needsPin=Boolean(!config?.hasPin||!sameIdentity||masterPassword||accountVerified);
  const save = async () => {
    if (!config) return;
    setBusy('save'); setTestedVersion(''); setError('');
    const credentials=takeCredentials();const code=pin;setPin('');
    try {
      let client:VaultClient|null=null;
      if(native&&enabled&&needsPin){
        if(code.length!==6){setError('请设置 6 位保险库解锁码。');return;}
        const tested=await testVaultwardenConfig(origin.trim());
        if(!alive.current)return;
        try{client=await verifyAccount(tested.origin,credentials);}catch(error){setError(loginError(error));return;}
      }
      if(!alive.current)return;
      if(client)clearTimeout(timer.current);
      if(native&&enabled&&!needsPin&&config.enabled&&sameIdentity){close();return;}
      const body={revision:config.revision??null,origin:origin.trim(),enabled,...(client?{pin:code}:{})};
      const result=client?await client.rpc<VaultwardenConfigurationResponse>('saveVerified',body):await saveVaultwardenConfig(body);
      if(!alive.current)return;
      setConfig(result);
      void refreshIntegrationAfterWrite('lifecycle');
      if(client&&result.enabled&&result.origin&&candidate.current===client){
        const {stageVaultHandoff}=await import('@/services/integrations/vaultwarden-session');
        if(!alive.current||candidate.current!==client)return;
        clearTimeout(timer.current);candidate.current=null;
        stageVaultHandoff(owner,result.origin,client);
        publishVaultwardenChange(new VaultwardenChangeEvent(result.origin));
        notify.success({ title: '保险库账号已验证并启用' });
      }else{
        discard();
        publishVaultwardenChange(new VaultwardenChangeEvent());
        notify.success({ title: result.enabled ? 'Vaultwarden 服务已验证并启用' : 'Vaultwarden 配置已保存（停用）' });
      }
      close();
    } catch (error) { discard();setError(errorText(error)); }
    finally { credentials.secret='';setBusy(null); }
  };
  const copyOrigin = async () => {
    try {
      await navigator.clipboard.writeText(origin.trim());
      notify.success({ title: '已复制服务器地址' });
    } catch {
      notify.error({ title: '复制地址失败' });
    }
  };
  return (
    <>
      <Modal
        title={
          <IntegrationDialogIdentity
            id="vaultwarden"
            name="Vaultwarden"
            badge={
              config
                ? config.origin
                  ? config.enabled
                    ? '已配置'
                    : '已停用'
                  : '未配置'
                : undefined
            }
          />
        }
        close={close}
        dismissDisabled={Boolean(busy)}
        bodyLayout="flush"
        width="wide"
        footer={
          <DialogFooter className={integrationDialogFooter}>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void test()}
              disabled={!config || !origin.trim() || Boolean(busy)}
            >
              {busy === 'test' && <Spinner />}测试连接
            </Button>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={close}
                disabled={Boolean(busy)}
              >
                关闭
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => void save()}
                disabled={!config || !origin.trim() || Boolean(busy)}
              >
                {busy === 'save' && <Spinner />}
                {enabled ? '验证并启用' : '保存配置'}
              </Button>
            </div>
          </DialogFooter>
        }
      >
        <div className="integration-form">
          {error && (
            <Alert variant="destructive" role="alert">
              <CircleAlert className="size-4" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {testedVersion && (
            <Alert variant="success" role="status">
              <CircleCheck className="size-4" />
              <AlertDescription>连接成功 · {testedVersion}</AlertDescription>
            </Alert>
          )}
          <Frame spacing="sm">
            <FrameHeader>
              <FrameTitle>连接配置</FrameTitle>
            </FrameHeader>
            <FramePanel
              className="grid min-w-0 gap-3"
              aria-busy={loading || undefined}
              aria-label={loading ? '正在读取配置' : undefined}
            >
              {(loading || config) && (
                <>
                  <div className="integration-form-row">
                    <label htmlFor="vaultwarden-origin" className="text-sm font-medium">
                      服务器地址
                    </label>
                    {loading ? (
                      <Skeleton className="h-8 w-full" />
                    ) : (
                      <InputGroup className={integrationInputGroup}>
                        <InputGroupInput
                          id="vaultwarden-origin"
                          name="origin"
                          value={origin}
                          title={origin}
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                            discard();
                            setOrigin(e.target.value);
                            setTestedVersion('');
                            setError('');
                          }}
                          disabled={Boolean(busy)}
                          placeholder="https://app.example.com/vault"
                          className="min-w-0 text-(length:--font-size-ui)"
                        />
                        <InputGroupAddon align="inline-end">
                          <InputGroupButton
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            title="复制服务器地址"
                            aria-label="复制服务器地址"
                            disabled={!origin.trim() || Boolean(busy)}
                            onClick={copyOrigin}
                          >
                            <Copy className="size-3.5" aria-hidden="true" />
                          </InputGroupButton>
                        </InputGroupAddon>
                      </InputGroup>
                    )}
                    <small className="text-muted-foreground">
                      支持受信任的公网 HTTPS 服务根地址或 /vault 路径。
                    </small>
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-3">
                    <div className="grid min-w-0 gap-1.5">
                      <label htmlFor="vaultwarden-enabled" className="text-sm font-medium">
                        启用保险库
                      </label>
                      <small className="text-muted-foreground">
                        {native
                          ? '验证并启用后直接进入保险库。'
                          : '启用后从「工具」页打开保险箱。停用不会停止服务或删除密码。'}
                      </small>
                    </div>
                    {loading ? (
                      <Skeleton className="h-4 w-8 shrink-0" />
                    ) : (
                      <Switch
                        id="vaultwarden-enabled"
                        aria-label="启用保险库"
                        checked={enabled}
                        disabled={Boolean(busy)}
                        onCheckedChange={(value: boolean) => {
                          discard();
                          setEnabled(value);
                        }}
                      />
                    )}
                  </div>
                  {loading ? (
                    <Skeleton className="h-lh w-36" />
                  ) : (
                    config?.verifiedVersion && (
                      <small className="text-muted-foreground">
                        最近验证的服务版本：{config.verifiedVersion}
                      </small>
                    )
                  )}
                  {origin.trim().startsWith('http://') && (
                    <small className="text-muted-foreground">
                      当前 HTTP 地址仅用于探活；注册及登录需要受信任的 HTTPS。
                    </small>
                  )}
                </>
              )}
            </FramePanel>
          </Frame>
          {config && native && enabled && (
            <Frame spacing="sm">
              <FrameHeader>
                <FrameTitle>账号授权</FrameTitle>
              </FrameHeader>
              <FramePanel className="grid min-w-0 gap-3">
                <div className="integration-form-row">
                  <label htmlFor="vaultwarden-email" className="text-sm font-medium">
                    保险库邮箱
                  </label>
                  <WorkspaceInput
                    appearance="surface"
                    className="h-8 px-2.5"
                    id="vaultwarden-email"
                    name="vaultEmail"
                    type="email"
                    autoComplete="username"
                    value={vaultEmail}
                    disabled={Boolean(busy)}
                    onChange={(e) => {
                      discard();
                      setVaultEmail(e.target.value);
                    }}
                  />
                </div>
                <div className="integration-form-row">
                  <label htmlFor="vaultMasterPassword" className="text-sm font-medium">
                    主密码
                  </label>
                  <form autoComplete="off" className="min-w-0" onSubmit={(e) => e.preventDefault()}>
                    <IntegrationSecretInput
                      appearance="surface"
                      id="vaultMasterPassword"
                      label="Vaultwarden 主密码"
                      autoComplete="current-password"
                      value={masterPassword}
                      placeholder={config.hasPassword ? '已加密保存' : ''}
                      disabled={Boolean(busy)}
                      onChange={(value) => {
                        discard();
                        setMasterPassword(value);
                      }}
                    />
                  </form>
                  <small className="text-muted-foreground">
                    主密码加密保存在服务器，用于解锁保险库；不会回显。
                  </small>
                </div>
                <div className="integration-form-row">
                  <label
                    htmlFor={needsPin ? 'vault-setup-code' : undefined}
                    className="text-sm font-medium"
                  >
                    保险库解锁码
                  </label>
                  {needsPin ? (
                    <div className="grid min-w-0 gap-1.5">
                      <small className="text-muted-foreground">设置 6 位数字，用于快速解锁。</small>
                      <VaultUnlockCodeInput
                        id="vault-setup-code"
                        label="保险库解锁码"
                        value={pin}
                        onChange={setPin}
                        disabled={Boolean(busy)}
                      />
                      {config.hasPassword && !masterPassword && !accountVerified && (
                        <small className="text-muted-foreground">
                          首次设置请同时输入 Vaultwarden 主密码。
                        </small>
                      )}
                    </div>
                  ) : (
                    <div className="flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-2">
                      <small className="text-muted-foreground">已设置</small>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={Boolean(busy)}
                        onClick={() => setResetOpen(true)}
                      >
                        重置解锁码
                      </Button>
                    </div>
                  )}
                </div>
                {accountVerified && (
                  <Alert variant="success" role="status">
                    <CircleCheck className="size-4" />
                    <AlertDescription>账号已验证</AlertDescription>
                  </Alert>
                )}
              </FramePanel>
            </Frame>
          )}
          <Frame spacing="sm">
            <FrameHeader>
              <FrameTitle>客户端</FrameTitle>
            </FrameHeader>
            <FramePanel className="grid min-w-0 gap-3">
              <VaultwardenClientLinks />
            </FramePanel>
          </Frame>
        </div>
      </Modal>
      {resetOpen && config?.revision && config.origin && (
        <VaultPinResetDialog
          title="重置解锁码"
          initialEmail={config.vaultEmail ?? ''}
          close={() => setResetOpen(false)}
          onReset={async (email, password, newPin, signal) => {
            const { resetVaultwardenPin } =
              await import('@/services/integrations/vaultwarden-session');
            const result = await resetVaultwardenPin<VaultwardenConfigurationResponse>(
              owner,
              config.origin!,
              config.revision!,
              email,
              password,
              newPin,
              signal,
            );
            if (alive.current && !signal.aborted) {
              setConfig(result);
              setPin('');
              notify.success({ title: '保险库解锁码已重置' });
            }
          }}
        />
      )}
    </>
  );
}
