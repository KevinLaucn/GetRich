import type { LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { GoogleLogo, AppleLogo } from '@/components/common/ProviderLogos';
import gmail from '@/assets/brands/integrations/gmail.svg';
import outlook from '@/assets/brands/mail/outlook.png';
import amazon from '@/assets/brands/integrations/amazon-a.svg';
import etsy from '@/assets/brands/integrations/etsy.png';
import openai from '@/assets/brands/integrations/openai.png';
import facebook from '@/assets/brands/integrations/facebook.png';
import instagram from '@/assets/brands/integrations/instagram.png';
import whatsapp from '@/assets/brands/integrations/whatsapp.svg';
import wechat from '@/assets/brands/integrations/wechat.svg';
import ups from '@/assets/brands/integrations/ups.svg';
import fedex from '@/assets/brands/integrations/fedex.png';
import googleTranslate from '@/assets/brands/integrations/google-translate.png';
import { vaultPlatformGroup, type VaultPlatformBrand, type VaultPlatformGroup, type VaultPlatformItem } from './vault-platform-brand';

import type { VaultSiteIconSession } from './vault-site-icons';

const sources: Record<Exclude<VaultPlatformBrand, 'google' | 'apple'>, string> = {
  gmail, outlook, amazon, etsy, openai, facebook, instagram, whatsapp, wechat, ups, fedex, 'google-translate': googleTranslate,
};

/** Prefer bundled logos, then the configured vault's own icon service. */
export function VaultPlatformIcon({ item, group, iconSession, fallback: Icon, className }: {
  item?: VaultPlatformItem;
  group?: VaultPlatformGroup | null;
  iconSession?: VaultSiteIconSession | null;
  fallback: LucideIcon;
  className?: string;
}) {
  const platform = useMemo(() => item ? vaultPlatformGroup(item) : group, [item, group]);
  const selected = platform?.brand;
  const unknownHost = selected ? null : platform?.label;
  const [loaded, setLoaded] = useState<{ host: string; session: VaultSiteIconSession; src: string } | null>(null);
  useEffect(() => {
    if (!unknownHost || !iconSession) return;
    let active = true;
    void iconSession.load(unknownHost).then(src => {
      if (active && src) setLoaded({ host: unknownHost, session: iconSession, src });
    });
    return () => { active = false; };
  }, [unknownHost, iconSession]);
  const markClass = className ?? 'size-5';
  if (selected === 'google') return <GoogleLogo className={markClass} />;
  if (selected === 'apple') return <AppleLogo className={markClass} />;
  if (selected) return <img src={sources[selected]} alt="" className={`${markClass} object-contain`} draggable={false} />;
  if (loaded && loaded.host === unknownHost && loaded.session === iconSession) {
    return <img src={loaded.src} alt="" className={`${markClass} object-contain`} draggable={false} onError={() => setLoaded(null)} />;
  }
  return <Icon className={className ?? 'size-4'} aria-hidden="true" />;
}
