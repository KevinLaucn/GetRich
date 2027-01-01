import { BarChart3, Braces, PlugZap, type LucideIcon } from 'lucide-react';
import { useTheme } from 'next-themes';
import { cn } from 'cn';
import { chatChannelIcons } from '@/components/common/ChatChannelIcons';
import amazonLogo from '@/assets/brands/integrations/amazon-a.svg';
import etsyLogo from '@/assets/brands/integrations/etsy.png?inline';
import facebookLogo from '@/assets/brands/integrations/facebook.png?inline';
import fedexLogo from '@/assets/brands/integrations/fedex.png?inline';
import frankfurterLogo from '@/assets/brands/integrations/frankfurter.svg';
import gmailLogo from '@/assets/brands/integrations/gmail.svg';
import googleTranslateLogo from '@/assets/brands/integrations/google-translate.png?inline';
import instagramLogo from '@/assets/brands/integrations/instagram.png?inline';
import threadsLogo from '@/assets/brands/integrations/threads.svg';
import medusaLogo from '@/assets/brands/integrations/medusa.svg';
import openaiLogo from '@/assets/brands/integrations/openai.png?inline';
import upsLogo from '@/assets/brands/integrations/ups.svg';
import yuntuLogo from '@/assets/brands/integrations/yuntu.svg';
import wechatLogo from '@/assets/brands/integrations/wechat.svg';
import whatsappLogo from '@/assets/brands/integrations/whatsapp.svg';
import vaultwardenLogo from '@/assets/brands/integrations/vaultwarden.svg';
import vaultwardenDarkLogo from '@/assets/brands/integrations/vaultwarden-dark.svg';
import zernioLogo from '@/assets/brands/integrations/zernio.png?inline';

interface ServiceBrandDisplay {
  logo?: string;
  darkLogo?: string;
  logoClass?: string;
  icon?: LucideIcon;
  rainbow?: boolean;
}

const serviceDisplay: Record<string, ServiceBrandDisplay> = {
  etsy: { logo: etsyLogo, logoClass: 'rounded-full' },
  amazon: { logo: amazonLogo },
  'amazon-sp-api': { logo: amazonLogo },
  'amazon-ads': { logo: amazonLogo },
  medusa: { logo: medusaLogo },
  fedex: { logo: fedexLogo },
  ups: { logo: upsLogo },
  yuntu: { logo: yuntuLogo },
  zernio: { logo: zernioLogo, logoClass: 'rounded-lg' },
  gmail: { logo: gmailLogo },
  'site-analytics': { icon: BarChart3, rainbow: true },
  'openai-codex': { logo: openaiLogo },
  'custom-ai-api': { icon: Braces, rainbow: true },
  'google-translate': { logo: googleTranslateLogo },
  frankfurter: { logo: frankfurterLogo },
  vaultwarden: { logo: vaultwardenLogo, darkLogo: vaultwardenDarkLogo },
  'wechat-bot': { logo: wechatLogo },
  web: { icon: chatChannelIcons.web, rainbow: true },
  instagram: { logo: instagramLogo, logoClass: 'rounded-lg' },
  threads: { logo: threadsLogo, logoClass: 'dark:invert' },
  facebook: { logo: facebookLogo },
  wechat: { logo: wechatLogo },
  whatsapp: { logo: whatsappLogo },
};

export interface IntegrationBrandProps {
  id: string;
  compact?: boolean;
  className?: string;
}

export function IntegrationBrand({ id, compact = false, className }: IntegrationBrandProps) {
  const {
    logo,
    darkLogo,
    logoClass,
    icon: Icon = PlugZap,
    rainbow = false,
  } = serviceDisplay[id] ?? {};
  const { resolvedTheme } = useTheme();
  const src = logo ? (resolvedTheme === 'dark' && darkLogo ? darkLogo : logo) : null;

  if (compact) {
    if (rainbow) {
      return (
        <span
          className={cn(
            'inline-flex size-5 shrink-0 items-center justify-center rounded-md text-foreground/80',
            className,
          )}
          style={{ background: 'var(--surface-unread-badge)' }}
        >
          {src ? (
            <img src={src} alt="" className={cn('size-full object-contain', logoClass)} />
          ) : (
            <Icon className="size-3.5" aria-hidden="true" />
          )}
        </span>
      );
    }
    return src ? (
      <img
        src={src}
        alt=""
        className={cn('w-auto max-h-5 max-w-6 shrink-0 object-contain', logoClass, className)}
      />
    ) : (
      <Icon className={cn('size-5 shrink-0 text-muted-foreground', className)} aria-hidden="true" />
    );
  }

  return (
    <span
      className={cn(
        'inline-flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border bg-muted/30 p-2 text-muted-foreground',
        className,
      )}
    >
      {rainbow ? (
        <span
          className="inline-flex size-full items-center justify-center rounded-lg text-foreground/80"
          style={{ background: 'var(--surface-unread-badge)' }}
        >
          <Icon className="size-4.5" aria-hidden="true" />
        </span>
      ) : src ? (
        <img
          src={src}
          alt=""
          className={cn('size-full object-contain', logoClass)}
        />
      ) : (
        <Icon className="size-6" aria-hidden="true" />
      )}
    </span>
  );
}
