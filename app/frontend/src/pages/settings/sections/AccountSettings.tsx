import { useEffect, useRef, useState, type ChangeEvent, type CompositionEvent, type Dispatch, type SetStateAction } from 'react';
import type { LocalProfile } from '@/app/App';
import { useTheme } from 'next-themes';
import { Mail, Upload, UserRound } from 'lucide-react';
import { notify } from '@/components/common/notifications';
import { getMemoryCacheScope } from '@/lib/query-client';
import { Badge } from '@/components/reui/badge';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
declare const __GETRICH_CLIENT_SOURCE_URL__: string;
import { WorkspaceFileInput, WorkspaceInput } from '@/components/common/WorkspaceField';
import { availableNav } from '@/config/navigation';
import { useVaultwardenOrigin } from '@/services/integrations/vaultwarden-capability';
import { workspaceFontOptions } from '@/config/workspace-fonts';
import { useContextPanel } from '@/components/common/context-panel';
import { avatarMimeTypes, prepareAvatar, profileNameLimit } from '@/services/auth/local-profile';
import harmonyLicense from '@/assets/fonts/HarmonyOS-Sans-LICENSE.txt?url';
import { AccountChoice } from '../components/AccountChoice';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

const nameSaveDelay = 400;
const themes = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
];
const zonePresets = [
  ['Asia/Shanghai', '中国大陆（上海）'],
  ['Asia/Hong_Kong', '香港'],
  ['Asia/Singapore', '新加坡'],
  ['Asia/Tokyo', '东京'],
  ['Europe/London', '伦敦'],
  ['Europe/Paris', '巴黎'],
  ['America/New_York', '纽约'],
  ['America/Chicago', '芝加哥'],
  ['America/Los_Angeles', '洛杉矶'],
  ['Australia/Sydney', '悉尼'],
  ['UTC', 'UTC'],
];

function timeZoneOptions() {
  const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return [
    { value: 'device', label: '跟随设备' },
    ...zonePresets.map(([value, label]) => ({ value, label })),
    ...(deviceZone && !zonePresets.some(([value]) => value === deviceZone)
      ? [{ value: deviceZone, label: deviceZone.replaceAll('_', ' ') }]
      : []),
  ];
}

interface FlushNameSave {
  (showError?: boolean): void;
  cancel: () => void;
}

export interface AccountSettingsProps {
  email: string;
  profile: LocalProfile;
  updateProfile: (patch: Partial<LocalProfile>) => boolean;
}

export function AccountSettings({
  email,
  profile,
  updateProfile,
}: AccountSettingsProps) {
  const landingPages = availableNav(Boolean(useVaultwardenOrigin())).filter(([route]) => route !== 'settings' && route !== 'vault').map(([value, label]) => ({ value, label }));
  const { open: contextOpen, activeToolId, selectTool } = useContextPanel();
  const assistant = contextOpen && activeToolId === 'assistant';
  const { theme, setTheme } = useTheme();
  const [fullName, setFullName] = useState<string>(profile.fullName);
  const [uploading, setUploading] = useState<boolean>(false);
  const picker = useRef<HTMLInputElement | null>(null);
  const initials = Array.from(profile.fullName).slice(0, 2).join('').toLocaleUpperCase();
  const nameSave = useRef<FlushNameSave | null>(null);
  const composing = useRef<boolean>(false);

  useEffect(() => {
    const flush = (): void => nameSave.current?.(false);
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []);

  function scheduleName(value: string): void {
    nameSave.current?.cancel();
    const name = value.trim();
    if (!name || name === profile.fullName) return;
    const flush = ((showError = true): void => {
      flush.cancel();
      if (!updateProfile({ fullName: name }) && showError) {
        notify.error({ title: '未能保存全名，请重试' });
      }
    }) as FlushNameSave;
    const timer = window.setTimeout(flush, nameSaveDelay);
    flush.cancel = () => {
      window.clearTimeout(timer);
      nameSave.current = null;
    };
    nameSave.current = flush;
  }

  function persist(patch: Partial<LocalProfile>, success = ''): void {
    const saved = updateProfile(patch);
    if (!saved) notify.error({ title: '未能保存个人资料，请重试' });
    else if (success) notify.success({ title: success });
  }

  async function upload([file]: readonly File[]): Promise<void> {
    if (!file) return;
    const scopeKey = getMemoryCacheScope();
    setUploading(true);
    try {
      const avatar = await prepareAvatar(file);
      if (scopeKey === getMemoryCacheScope()) persist({ avatar }, '头像已更新');
    } catch (error: unknown) {
      notify.error({ title: error instanceof Error ? error.message : '头像上传失败', scopeKey });
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="grid gap-4">
      <SettingsGroup id="account-profile-heading" title="个人资料">
        <SettingsRow title="头像照片" description="PNG、JPG 或 WebP，不超过 5 MB。">
          <div className="flex flex-wrap items-center gap-2 @sm:justify-end">
            <WorkspaceFileInput ref={picker} accept={avatarMimeTypes.join(',')} onFiles={upload} />
            <Button
              type="button"
              size="icon-lg"
              variant="ghost"
              className="size-10 rounded-full p-0"
              aria-label="上传头像"
              disabled={uploading}
              onClick={() => picker.current?.click()}
            >
              <Avatar size="lg">
                {profile.avatar && <AvatarImage src={profile.avatar} alt="" />}
                <AvatarFallback>{initials || <UserRound aria-hidden="true" />}</AvatarFallback>
              </Avatar>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={uploading}
              onClick={() => picker.current?.click()}
            >
              <Upload aria-hidden="true" /> {uploading ? '正在处理' : '上传照片'}
            </Button>
            {profile.avatar && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={uploading}
                onClick={() => persist({ avatar: '' }, '已移除头像')}
              >
                移除
              </Button>
            )}
          </div>
        </SettingsRow>
        <SettingsRow title="全名" labelFor="account-display-name">
          <WorkspaceInput
            id="account-display-name"
            autoComplete="name"
            maxLength={profileNameLimit}
            placeholder="输入全名"
            value={fullName}
            onChange={(event: ChangeEvent<HTMLInputElement>) => {
              const value = event.target.value;
              setFullName(value);
              if (!composing.current) scheduleName(value);
            }}
            onCompositionStart={() => {
              composing.current = true;
              nameSave.current?.cancel();
            }}
            onCompositionEnd={(event: CompositionEvent<HTMLInputElement>) => {
              composing.current = false;
              scheduleName(event.currentTarget.value);
            }}
            onBlur={() => {
              nameSave.current?.();
              setFullName(fullName.trim() || profile.fullName);
            }}
          />
        </SettingsRow>
        <SettingsRow title="电子邮件">
          <div className="flex min-w-0 items-center gap-2 text-muted-foreground">
            <span className="min-w-0 break-all" title={email}>
              {email}
            </span>
            <Badge variant="outline" size="sm" role="img" aria-label="登录邮箱">
              <Mail aria-hidden="true" />
            </Badge>
          </div>
        </SettingsRow>
        <SettingsRow title="时区">
          <AccountChoice
            label="时区"
            options={timeZoneOptions()}
            value={profile.timeZone}
            onChange={(timeZone) => persist({ timeZone })}
          />
        </SettingsRow>
        <SettingsRow title="时间格式">
          <AccountChoice
            label="时间格式"
            options={[
              { value: '24h', label: '24 小时制' },
              { value: '12h', label: '12 小时制' },
            ]}
            value={profile.timeFormat === '12h' ? '12h' : '24h'}
            onChange={(timeFormat) =>
              persist({ timeFormat: timeFormat === '12h' ? '12h' : '24h' })
            }
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup id="account-preferences-heading" title="个人资料偏好">
        <SettingsRow title="语言">
          <AccountChoice
            label="语言"
            options={[
              { value: 'zh-CN', label: '简体中文' },
              { value: 'en-US', label: 'English' },
            ]}
            value={profile.locale === 'en-US' ? 'en-US' : 'zh-CN'}
            onChange={(locale) => persist({ locale: locale === 'en-US' ? 'en-US' : 'zh-CN' })}
          />
        </SettingsRow>
        <SettingsRow
          title="字体"
          description={
            <>
              仅影响工作台。所有可选字族均使用设备已安装的字体，未安装时回退到默认字体。{' '}
              HarmonyOS Sans SC（设备字体） ·{' '}
              <a className="font-credit underline" href={harmonyLicense} target="_blank" rel="noopener">
                字体许可
              </a>
            </>
          }
        >
          <AccountChoice
            label="字体"
            options={workspaceFontOptions}
            value={profile.font}
            onChange={(font) => persist({ font })}
          />
        </SettingsRow>
        <SettingsRow title="着陆页" description="从根地址打开工作台时进入的页面。">
          <AccountChoice
            label="着陆页"
            options={landingPages}
            value={profile.landing === 'vault' ? 'home' : profile.landing}
            onChange={(landing) => persist({ landing })}
          />
        </SettingsRow>
        <SettingsRow title="光暗模式">
          <AccountChoice label="光暗模式" options={themes} value={theme ?? 'light'} onChange={setTheme} />
        </SettingsRow>
        <SettingsRow title="招财 AI">
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label={assistant ? '收起招财 AI' : '打开招财 AI 面板'}
            onClick={() => selectTool('assistant')}
          >
            {assistant ? '收起' : '打开'}
          </Button>
        </SettingsRow>
        <SettingsRow title="开源许可与对应源代码" description="GetRich 客户端及第三方组件许可说明。">
          {isDesktopRuntime() ? <Button type="button" variant="outline" size="sm" onClick={()=>void desktopPlatform.openExternalUrl(__GETRICH_CLIENT_SOURCE_URL__)}>查看许可与源代码</Button> : <Button size="sm" variant="outline" nativeButton={false} render={<a href="/licenses/GETRICH-CLIENT-SOURCE.txt" target="_blank" rel="noopener noreferrer"/>}>查看许可与源代码</Button>}
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
