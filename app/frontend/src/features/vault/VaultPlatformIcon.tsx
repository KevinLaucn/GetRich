import type { LucideIcon } from 'lucide-react';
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
import { resolveVaultPlatform, type VaultPlatformBrand, type VaultPlatformItem } from './vault-platform-brand';

const sources: Record<Exclude<VaultPlatformBrand, 'google' | 'apple'>, string> = {
  gmail, outlook, amazon, etsy, openai, facebook, instagram, whatsapp, wechat, ups, fedex, 'google-translate': googleTranslate,
};

/** The renderer can only select a bundled asset, never an item-controlled URL. */
export function VaultPlatformIcon({ item, brand, fallback: Icon, className }: {
  item?: VaultPlatformItem;
  brand?: VaultPlatformBrand;
  fallback: LucideIcon;
  className?: string;
}) {
  const selected = item ? resolveVaultPlatform(item)?.id : brand;
  const markClass = className ?? 'size-5';
  if (selected === 'google') return <GoogleLogo className={markClass} />;
  if (selected === 'apple') return <AppleLogo className={markClass} />;
  if (selected) return <img src={sources[selected]} alt="" className={`${markClass} object-contain`} draggable={false} />;
  return <Icon className={className ?? 'size-4'} aria-hidden="true" />;
}
