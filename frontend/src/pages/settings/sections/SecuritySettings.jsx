import { KeyRound, LogOut, Monitor, ShieldCheck } from 'lucide-react';
import { Badge } from '@/components/reui/badge';
import { Button } from '@/components/ui/button';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

const unavailable = <Badge variant="outline">未接入</Badge>;

export function SecuritySettings({ email, onSignOut }) {
  return (
    <div className="grid gap-4">
      <SettingsGroup
        id="security-verification"
        title="登录与密码"
        description="查看用于进入工作台的邮箱和登录方式。"
        icon={KeyRound}
      >
        <SettingsRow title="登录邮箱">
          <span className="break-all text-sm text-muted-foreground">{email}</span>
        </SettingsRow>
        <SettingsRow title="登录方式">
          <Badge variant="secondary">邮箱与密码</Badge>
        </SettingsRow>
        <SettingsRow title="修改密码" description="接入账号服务后，可验证原密码再更新。">
          {unavailable}
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup
        id="security-two-step"
        title="两步验证与恢复"
        description="接入后可增加登录验证，并准备失去设备时的恢复方式。"
        icon={ShieldCheck}
      >
        <SettingsRow title="验证器应用" description="使用验证器生成一次性验证码。">
          {unavailable}
        </SettingsRow>
        <SettingsRow title="备用恢复方式" description="更换或丢失验证设备时恢复账号。">
          {unavailable}
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup
        id="security-session"
        title="登录会话"
        description="只显示当前会话，不列出未验证的设备。"
        icon={Monitor}
      >
        <SettingsRow title="当前浏览器" description="退出后，需要重新登录才能访问工作台。">
          <Button type="button" size="sm" variant="outline" onClick={onSignOut}>
            <LogOut aria-hidden="true" /> 退出登录
          </Button>
        </SettingsRow>
        <SettingsRow title="其他设备" description="跨设备会话列表与远程退出尚未接入。">
          {unavailable}
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
