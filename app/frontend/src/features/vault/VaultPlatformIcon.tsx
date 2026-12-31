import type { LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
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
import { vaultPlatformPresentation, type VaultPlatformBrand, type VaultPlatformGroup, type VaultPlatformItem } from './vault-platform-brand';

import type { VaultSiteIconSession } from './vault-site-icons';

const sources: Record<Exclude<VaultPlatformBrand, 'google' | 'apple'>, string> = {
  gmail, outlook, amazon, etsy, openai, facebook, instagram, whatsapp, wechat, ups, fedex, 'google-translate': googleTranslate,
};

const visibility = new WeakMap<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

export function VaultPlatformIcon({ item, group, iconHost, iconSession, fallback: Icon, className }: {
  item?: VaultPlatformItem;
  group?: VaultPlatformGroup | null;
  iconHost?: string | null;
  iconSession?: VaultSiteIconSession | null;
  fallback: LucideIcon;
  className?: string;
}) {
  const detail = useMemo(() => item ? vaultPlatformPresentation(item) : null, [item]);
  const selected = (detail ? detail.platform : group)?.brand;
  const host = detail ? detail.iconHost : iconHost === undefined ? group?.iconHost : iconHost;
  const element = useRef<HTMLSpanElement>(null);
  const [loaded, setLoaded] = useState<{ host: string; session: VaultSiteIconSession; src: string } | null>(null);
  useEffect(() => {
    setLoaded(null);
    const node = element.current;
    if (!node || !host || !iconSession || typeof IntersectionObserver === 'undefined') return;
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) visibility.get(entry.target)?.(entry.isIntersecting);
    });
    let unsubscribe: (() => void) | undefined;
    visibility.set(node, visible => {
      if (visible) {
        unsubscribe ??= iconSession.subscribe(host, src => setLoaded(src ? { host, session: iconSession, src } : null));
      } else if (unsubscribe) {
        unsubscribe();
        unsubscribe = undefined;
        setLoaded(null);
      }
    });
    observer.observe(node);
    return () => {
      observer?.unobserve(node);
      visibility.delete(node);
      unsubscribe?.();
    };
  }, [host, iconSession]);

  let mark;
  if (loaded && loaded.host === host && loaded.session === iconSession) {
    mark = <img key={loaded.src} src={loaded.src} alt="" className="size-full object-contain" draggable={false} onError={() => setLoaded(null)} />;
  } else if (selected === 'google') mark = <GoogleLogo className="size-full" />;
  else if (selected === 'apple') mark = <AppleLogo className="size-full" />;
  else if (selected) mark = <img src={sources[selected]} alt="" className="size-full object-contain" draggable={false} />;
  else mark = <Icon className={className ? 'size-full' : 'size-4'} />;
  return <span ref={element} className={`inline-flex shrink-0 items-center justify-center ${className ?? 'size-5'}`} aria-hidden="true">{mark}</span>;
}
