import { WorkspaceAction } from '@/components/common/WorkspaceAction';
import { useEffect, useRef, useState } from 'react';
import { EyeIcon, EyeOffIcon } from 'lucide-react';
import { PageWash } from '@/components/blocks/app-shell-31/components/page-wash';
import { ReuiGlyph } from '@/components/blocks/app-shell-31/components/reui-mark';
import { GLASS_LEAN, SHELL_TOKENS } from '@/components/blocks/app-shell-31/components/shell-tokens';
import { Button } from '@/components/ui/button';
import { WorkspaceInput } from '@/components/common/WorkspaceField';
import { AppleLogo, GoogleLogo } from './components/ProviderLogos';

const PROVIDERS = [
  { name: 'Google', Icon: GoogleLogo },
  { name: 'Apple', Icon: AppleLogo },
];

export function SignInPage({ authenticate }) {
  const title = useRef(null);
  const submitting = useRef(false);
  const [shown, setShown] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    title.current?.focus();
  }, []);

  async function submit(event) {
    event.preventDefault();
    if (submitting.current) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    submitting.current = true;
    setPending(true);
    setError('');
    try {
      if (!(await authenticate(fields.get('email'), fields.get('password')))) {
        setError('邮箱或密码不正确。');
      }
    } catch {
      setError('暂时无法登录，请重试。');
    } finally {
      form.elements.password.value = '';
      setShown(false);
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <main
      className={`bg-background relative isolate grid min-h-svh place-items-center overflow-clip px-4 py-8 ${SHELL_TOKENS}`}
    >
      <PageWash />
      <section
        aria-labelledby="sign-in-title"
        data-slot="sign-in-glass"
        className="relative w-full max-w-[26rem] rounded-(--radius-auth-frame) bg-(--shell-auth-glass) p-1.5 text-(--shell-ink) shadow-(--shell-auth-shadow) backdrop-blur-xl"
      >
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 rounded-[inherit] shadow-(--shell-rim) ${GLASS_LEAN}`}
        />
        <div
          data-slot="sign-in-sheet"
          className="relative rounded-(--radius-auth-sheet) bg-(--shell-auth-sheet) px-6 pt-8 pb-6 sm:px-8"
        >
          <header className="mb-6 flex flex-col items-center gap-4 text-center">
            <span className="grid size-11 place-items-center rounded-full bg-(--shell-auth-mark) shadow-(--shell-rim)">
              <ReuiGlyph className="size-9" />
            </span>
            <div className="grid gap-1.5">
              <h1
                id="sign-in-title"
                ref={title}
                tabIndex={-1}
                className="text-xl font-medium outline-none"
              >
                登录搞钱办
              </h1>
              <p className="text-xs text-(--shell-ink-soft)">使用演示账号进入运营工作台。</p>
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
          <form onSubmit={submit} aria-busy={pending} className="grid gap-4">
            <label className="grid gap-1.5">
              <span className="text-xs font-medium">邮箱</span>
              <WorkspaceInput
                name="email"
                type="email"
                maxLength={254}
                autoComplete="username"
                required
                disabled={pending}
                className="bg-(--shell-auth-field) font-(family-name:--font-auth-field) font-normal"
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
                className="bg-(--shell-auth-field) pr-10 font-(family-name:--font-auth-field) font-normal"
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
              className="h-9 rounded-full bg-(--shell-auth-submit) text-xs text-(--shell-auth-submit-ink) hover:bg-(--shell-auth-submit-hover)"
            >
              {pending ? '正在验证…' : '登录'}
            </Button>
          </form>
          <p className="mt-4 text-xs text-(--shell-ink-soft)">
            仅供本地演示，不要使用真实邮箱密码。
          </p>
        </div>
      </section>
    </main>
  );
}
