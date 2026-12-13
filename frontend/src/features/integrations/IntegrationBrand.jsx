import { BarChart3, PlugZap } from 'lucide-react';
import { useTheme } from 'next-themes';
import { cn } from 'cn';
import amazonLogo from '@/assets/brands/integrations/amazon.png?inline';
import amazonDarkLogo from '@/assets/brands/integrations/amazon-dark.svg?inline';
import etsyLogo from '@/assets/brands/integrations/etsy.png?inline';
import fedexLogo from '@/assets/brands/integrations/fedex.png?inline';
import nylasLogo from '@/assets/brands/integrations/nylas.png?inline';
import upsLogo from '@/assets/brands/integrations/ups.svg';

const serviceDisplay = {
  etsy: { logo: etsyLogo, logoClass: 'rounded-full' },
  amazon: {
    logo: amazonLogo,
    darkLogo: amazonDarkLogo,
    logoClass: 'max-w-14',
  },
  nylas: { logo: nylasLogo },
  fedex: { logo: fedexLogo, logoClass: 'max-w-10' },
  ups: { logo: upsLogo },
  'site-analytics': { icon: BarChart3 },
};

export function IntegrationBrand({ id, compact = false }) {
  const { logo, darkLogo, logoClass, icon: Icon = PlugZap } = serviceDisplay[id] ?? {};
  const { resolvedTheme } = useTheme();
  return logo ? (
    <img
      src={resolvedTheme === 'dark' && darkLogo ? darkLogo : logo}
      alt=""
      className={cn(
        'w-auto shrink-0 object-contain object-left',
        compact ? 'max-h-5 max-w-6' : 'h-7',
        logoClass,
        compact && 'max-w-6',
      )}
    />
  ) : (
    <Icon
      className={cn('shrink-0 text-muted-foreground', compact ? 'size-5' : 'size-7')}
      aria-hidden="true"
    />
  );
}
