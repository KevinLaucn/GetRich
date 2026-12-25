import { useVaultwardenOrigin } from '@/services/integrations/vaultwarden-capability';
import { VaultOfficialWebLink } from '@/features/vault/VaultOfficialWebLink';
import { nativeVaultAvailable } from '@/services/integrations/vault-native-availability';
import { NativeVaultPage } from '@/features/vault/NativeVaultPage';

export function VaultPage() {
  const origin = useVaultwardenOrigin();
  if (!origin) return null;
  if (nativeVaultAvailable(origin)) {
    return <NativeVaultPage key={origin} origin={origin}/>;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4">
      <h1 className="font-medium">密码保险库</h1>
      <p role="status" className="text-sm text-muted-foreground">
        {origin.startsWith('https:') ? '保险库服务已连接，此服务地址暂不支持原生密码管理，请使用官方 Web。' : '当前 HTTP 服务仅用于探活，实际密码管理需要受信任的 HTTPS。'}
      </p>
      <VaultOfficialWebLink origin={origin}/>
    </div>
  );
}
