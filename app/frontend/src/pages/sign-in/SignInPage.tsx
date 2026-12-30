import { Spinner } from '@/components/ui/spinner';
import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { EyeIcon, EyeOffIcon } from 'lucide-react';
import { PageWash } from '@/components/blocks/app-shell/components/page-wash';
import { ReuiGlyph } from '@/components/blocks/app-shell/components/reui-mark';
import { GLASS_LEAN, SHELL_TOKENS } from '@/components/blocks/app-shell/components/shell-tokens';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { publicDocumentPaths } from '@/config/page-paths';
import {
  desktopPlatform,
  getActiveDesktopServer,
  isDesktopRuntime,
  type CapabilityCheckResult,
  type DesktopBootstrapState,
} from '@/lib/platform';
import { AppleLogo, GoogleLogo } from './components/ProviderLogos';

export interface SignInPageProps {
  startup?: DesktopBootstrapState;
  authenticate: (email: string, password: string) => Promise<boolean>;
  loading?: boolean;
}

const PROVIDERS = [
  { name: 'Google', Icon: GoogleLogo },
  { name: 'Apple', Icon: AppleLogo },
];

const publicDocuments = [
  { label: '隐私政策', href: publicDocumentPaths.privacy },
  { label: '服务条款', href: publicDocumentPaths.terms },
  { label: '数据删除', href: publicDocumentPaths.dataDeletion },
];

const controlSkeleton = 'h-9 rounded-full motion-reduce:animate-none';

export function SignInPage({ authenticate, loading = false, startup }: SignInPageProps) {
  const desktopMode = isDesktopRuntime();
  const submitting = useRef<boolean>(false);
  const initialCheck = useRef<Promise<CapabilityCheckResult | null> | null>(null);
  const [shown, setShown] = useState<boolean>(false);
  const [pending, setPending] = useState<boolean>(false);
  const [error, setError] = useState<string>('');
  const [targetServer, setTargetServer] = useState<string>(() => getActiveDesktopServer() ?? '');
  const [serverStatus, setServerStatus] = useState<CapabilityCheckResult | null>(null);
  const [defaultEmail, setDefaultEmail] = useState<string>('');

  useEffect(() => {
    if (!desktopMode) return;
    let active = true;
    const check = (startup ? Promise.resolve(startup) : desktopPlatform.bootstrapState()).then((boot) => {
      if (!active) return null;
      if (boot.accounts[0]?.email) setDefaultEmail(boot.accounts[0].email);
      const initialServer = boot.defaultServer ?? boot.activeServer ?? boot.servers[0]?.origin ?? '';
      if (!initialServer) return null;
      setTargetServer(initialServer);
      return checkServerConnection(initialServer);
    }).catch(() => null);
    initialCheck.current = check;
    void check.finally(() => {
      if (active) initialCheck.current = null;
    });
    return () => {
      active = false;
    };
  }, [desktopMode, startup]);

  async function checkServerConnection(target: string): Promise<CapabilityCheckResult | null> {
    if (!target.trim()) {
      setError('未配置默认服务端地址。');
      return null;
    }
    setError('');
    try {
      const result = await desktopPlatform.connectServer(target);
      setServerStatus(result);
      setTargetServer(result.serverOrigin);
      if (!result.compatible) {
        setError(`客户端版本过低，服务器要求至少 v${result.capabilities.minDesktopVersion}，请先更新客户端。`);
      }
      return result;
    } catch (cause) {
      setServerStatus(null);
      const reason =
        typeof cause === 'string'
          ? cause
          : cause instanceof Error
            ? cause.message
            : '无法连接到服务器，请检查地址与网络。';
      setError(
        reason.includes('HTTP 404')
          ? '已连上服务器，但服务端尚未部署包含桌面能力接口（/api/system/capabilities）的新版镜像。'
          : reason,
      );
      return null;
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting.current) return;
    // React releases currentTarget after this event. Capture fields before
    // awaiting the native check or disabling the form controls.
    const form = event.currentTarget;
    const fields = new FormData(form);
    const email = String(fields.get('email') ?? '');
    const password = String(fields.get('password') ?? '');
    submitting.current = true;
    setPending(true);
    try {
      if (desktopMode && !serverStatus?.compatible) {
        const check = await (initialCheck.current ?? checkServerConnection(targetServer));
        if (!check?.compatible || !form.isConnected) return;
      }
      setError('');
      if (!(await authenticate(email, password))) {
        setError('邮箱或密码不正确。');
      }
    } catch {
      setError('暂时无法登录，请重试。');
    } finally {
      const passwordInput = form.elements.namedItem('password');
      if (passwordInput instanceof HTMLInputElement) {
        passwordInput.value = '';
      }
      setShown(false);
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <main
      data-slot="sign-in"
      className={`relative isolate grid min-h-svh place-items-center overflow-clip px-4 py-8 ${SHELL_TOKENS}`}
    >
      <PageWash />
      <section
        aria-labelledby="sign-in-title"
        data-slot="sign-in-glass"
        className="relative w-full max-w-[26rem] rounded-(--radius-auth-frame) p-1.5 text-(--shell-ink) shadow-(--shell-auth-shadow)"
      >
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 hidden rounded-[inherit] shadow-(--shell-rim) dark:block ${GLASS_LEAN}`}
        />
        <div
          data-slot="sign-in-sheet"
          className="relative rounded-(--radius-auth-sheet) bg-(--shell-auth-sheet) px-6 pt-8 pb-6 sm:px-8"
        >
          <header className="mb-6 flex flex-col items-center gap-4 text-center">
            <span className="grid size-16 place-items-center rounded-full bg-(--shell-auth-mark) shadow-(--shell-rim)">
              <ReuiGlyph className="size-14" />
            </span>
            <div className="grid gap-1.5">
              <h1 id="sign-in-title" className="text-xl font-medium outline-none">
                登录搞钱办
              </h1>
              <p className="text-xs text-(--shell-ink-soft)">全域运营平台</p>
            </div>
          </header>
          <div className="mb-6 grid gap-4" aria-label="第三方登录">
            <div className="grid grid-cols-2 gap-2.5" aria-describedby="provider-availability">
              {PROVIDERS.map(({ name, Icon }) => (
                <WorkspaceAction
                  key={name}
                  type="button"
                  disabled
                  className="flex h-9 items-center justify-center gap-2 rounded-full border border-(--shell-line) bg-(--shell-auth-field) text-xs font-medium text-(--shell-ink-soft)"
                >
                  <Icon className="size-4 shrink-0" />
                  {name}
                </WorkspaceAction>
              ))}
            </div>
            <p
              id="provider-availability"
              className="-mt-2 text-center text-xs text-(--shell-ink-soft)"
            >
              第三方登录暂未启用
            </p>
            <div className="flex items-center gap-3 text-xs text-(--shell-ink-soft)">
              <span
                aria-hidden="true"
                className="flex-1 border-t border-dashed border-(--shell-line)"
              />
              或使用邮箱
              <span
                aria-hidden="true"
                className="flex-1 border-t border-dashed border-(--shell-line)"
              />
            </div>
          </div>
          {loading ? (
            <div
              role="status"
              aria-label="正在检查登录状态"
              aria-busy="true"
              className="grid gap-4"
            >
              <div aria-hidden="true" className="grid gap-1.5">
                <span className="text-xs font-medium">邮箱</span>
                <Skeleton className={controlSkeleton} />
              </div>
              <span aria-hidden="true" className="text-xs font-medium">
                密码
              </span>
              <Skeleton aria-hidden="true" className={`-mt-2.5 ${controlSkeleton}`} />
              <Skeleton aria-hidden="true" className={controlSkeleton} />
            </div>
          ) : (
            <form onSubmit={submit} aria-busy={pending} className="grid gap-4">
              <label className="grid gap-1.5">
                <span className="text-xs font-medium">邮箱</span>
                <WorkspaceInput
                  name="email"
                  type="email"
                  defaultValue={defaultEmail}
                  maxLength={254}
                  autoComplete="username"
                  required
                  disabled={pending}
                  className="bg-(--shell-auth-field) text-sm font-normal"
                />
              </label>
              <label className="grid gap-1.5 text-xs font-medium" htmlFor="sign-in-password">
                密码
              </label>
              <div className="relative -mt-2.5">
                <WorkspaceInput
                  id="sign-in-password"
                  name="password"
                  type={shown ? 'text' : 'password'}
                  maxLength={128}
                  autoComplete="current-password"
                  required
                  disabled={pending}
                  className="bg-(--shell-auth-field) pr-10 text-sm font-normal"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={shown ? '隐藏密码' : '显示密码'}
                  aria-pressed={shown}
                  onClick={() => setShown(!shown)}
                  className="absolute inset-y-0 right-1.5 my-auto rounded-full"
                >
                  {shown ? <EyeOffIcon /> : <EyeIcon />}
                </Button>
              </div>
              {error && (
                <p role="alert" className="text-xs text-destructive">
                  {error}
                </p>
              )}
              <Button
                type="submit"
                disabled={pending}
                className="h-9 rounded-full bg-(--shell-auth-submit) text-sm text-(--shell-auth-submit-ink) hover:bg-(--shell-auth-submit-hover)"
              >
                {pending ? <><Spinner aria-hidden="true" />正在验证…</> : '登录'}
              </Button>
            </form>
          )}
          <nav aria-label="服务与隐私" className="mt-4 flex flex-wrap justify-center">
            {publicDocuments.map(({ label, href }) =>
              desktopMode ? (
                <Button
                  key={href}
                  type="button"
                  variant="link"
                  size="xs"
                  disabled={!serverStatus}
                  onClick={() => {
                    if (!serverStatus) return;
                    void desktopPlatform.openExternalUrl(new URL(href, serverStatus.serverOrigin).href)
                      .catch(() => setError('无法打开页面，请检查默认浏览器设置。'));
                  }}
                >
                  {label}
                </Button>
              ) : (
                <Button
                  key={href}
                  variant="link"
                  size="xs"
                  nativeButton={false}
                  render={<a href={href} target="_blank" rel="noopener noreferrer" />}
                >
                  {label}
                </Button>
              ),
            )}
          </nav>
        </div>
      </section>
    </main>
  );
}
