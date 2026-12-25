import { Button } from '@/components/ui/button';
import { desktopPlatform } from '@/lib/platform';

const downloads = [
  ['浏览器扩展', 'https://bitwarden.com/download/#downloads-web-browser'],
  ['桌面客户端', 'https://bitwarden.com/download/#downloads-desktop'],
  ['移动客户端', 'https://bitwarden.com/download/#downloads-mobile'],
] as const;

export function VaultwardenClientLinks() {
  return (
    <div className="flex min-w-0 flex-col gap-2 wrap-anywhere">
      <p className="text-sm text-muted-foreground">在 Bitwarden 客户端登录界面选择自托管服务器，并填写上面的服务器地址。</p>
      <div className="flex flex-wrap gap-2">
        {downloads.map(([label, url]) => (
          <Button key={label} size="sm" variant="outline" onClick={() => void desktopPlatform.openExternalUrl(url)}>{label}</Button>
        ))}
      </div>
    </div>
  );
}
