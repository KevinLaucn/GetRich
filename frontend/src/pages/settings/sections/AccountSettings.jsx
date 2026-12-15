import { useEffect, useRef, useState } from 'react';
import { useTheme } from 'next-themes';
import { Mail, Upload, UserRound } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { WorkspaceFileInput, WorkspaceInput } from '@/components/common/WorkspaceField';
import { nav } from '@/config/navigation';
import { workspaceFontOptions } from '@/config/workspace-fonts';
import { avatarMimeTypes, prepareAvatar, profileNameLimit } from '@/services/auth/local-profile';
import harmonyLicense from '@/assets/fonts/HarmonyOS-Sans-LICENSE.txt?url';
import notoSansLicense from '@/assets/fonts/NotoSansSC-OFL.txt?url';
import notoSerifLicense from '@/assets/fonts/NotoSerifSC-OFL.txt?url';
import wenkaiLicense from '@/assets/fonts/LXGWWenKai-OFL.txt?url';
import { AccountChoice } from '../components/AccountChoice';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

const nameSaveDelay = 400;
const themes = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
];
const fontLicenses = new Map([
  ['harmony', harmonyLicense],
  ['noto-sans-sc', notoSansLicense],
  ['noto-serif-sc', notoSerifLicense],
  ['lxgw-wenkai', wenkaiLicense],
]);
const landingPages = nav
  .filter(([route]) => route !== 'settings')
  .map(([value, label]) => ({ value, label }));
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

export function AccountSettings({ email, profile, updateProfile, assistant, setAssistant }) {
  const { theme, setTheme } = useTheme();
  const fontLicense = fontLicenses.get(profile.font);
  const [fullName, setFullName] = useState(profile.fullName);
  const [feedback, setFeedback] = useState('');
  const [uploading, setUploading] = useState(false);
  const picker = useRef(null);
  const initials = Array.from(profile.fullName).slice(0, 2).join('').toLocaleUpperCase();
  const nameSave = useRef(null);
  const composing = useRef(false);

  useEffect(() => {
    const flush = () => nameSave.current?.(false);
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []);

  function scheduleName(value) {
    nameSave.current?.cancel();
    setFeedback('');
    const name = value.trim();
    if (!name || name === profile.fullName) return;
    const flush = (showError = true) => {
      flush.cancel();
      if (!updateProfile({ fullName: name }) && showError) {
        setFeedback('未能保存全名，请重试');
      }
    };
    const timer = window.setTimeout(flush, nameSaveDelay);
    flush.cancel = () => {
      window.clearTimeout(timer);
      nameSave.current = null;
    };
    nameSave.current = flush;
  }

  function persist(patch, success = '') {
    const saved = updateProfile(patch);
    setFeedback(saved ? success : '未能保存，请重试');
  }

  async function upload([file]) {
    if (!file) return;
    setUploading(true);
    try {
      persist({ avatar: await prepareAvatar(file) }, '头像已更新');
    } catch (error) {
      setFeedback(error.message);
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
            onChange={(event) => {
              const value = event.target.value;
              setFullName(value);
              if (!composing.current) scheduleName(value);
            }}
            onCompositionStart={() => {
              composing.current = true;
              nameSave.current?.cancel();
            }}
            onCompositionEnd={(event) => {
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
      </SettingsGroup>
      {feedback && (
        <small className="block text-end" role="status">
          {feedback}
        </small>
      )}
      <SettingsGroup id="account-preferences-heading" title="个人资料偏好">
        <SettingsRow title="语言">
          <span className="text-muted-foreground">简体中文</span>
        </SettingsRow>
        <SettingsRow
          title="字体"
          description={
            <>
              仅影响工作台。设备未安装苹方或微软雅黑时，会使用默认字体。{' '}
              {fontLicense && (
                <a className="font-credit underline" href={fontLicense} target="_blank" rel="noopener">
                  字体许可
                </a>
              )}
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
            value={profile.landing}
            onChange={(landing) => persist({ landing })}
          />
        </SettingsRow>
        <SettingsRow title="光暗模式">
          <AccountChoice label="光暗模式" options={themes} value={theme} onChange={setTheme} />
        </SettingsRow>
        <SettingsRow title="招财 AI">
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label={assistant ? '收起招财 AI' : '打开招财 AI 弹窗'}
            onClick={() => setAssistant(!assistant)}
          >
            {assistant ? '收起' : '打开'}
          </Button>
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
