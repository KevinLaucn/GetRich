import { ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { desktopPlatform, isDesktopRuntime } from '@/lib/platform';
import { officialVaultWebUrl } from './vault-web-url';

export function VaultOfficialWebLink({origin}:{origin:string}) {
  const url=officialVaultWebUrl(origin);
  if(!url)return null;
  if(isDesktopRuntime())return <Button type="button" size="sm" variant="outline" onClick={()=>void desktopPlatform.openExternalUrl(url)}><ExternalLink/>官方 Web</Button>;
  return <Button size="sm" variant="outline" render={<a href={url} target="_blank" rel="noopener noreferrer"/>} nativeButton={false}><ExternalLink/>官方 Web</Button>;
}
