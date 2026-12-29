import { useState } from 'react';
import { Copy, Link2, MailPlus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { MethodIcon, displayValue, channelNames } from './contact-channels';
import { ActionTooltip } from '@/components/common/ActionTooltip';
import { notify } from '@/components/common/notifications';
import { workspacePaths } from '@/config/page-paths';
import type { CrmIdentityInput } from '@/generated/api/types.gen';
import { navigateTo } from '@/lib/browser-navigation';
import { contactIdentityToken } from '@/services/contact-identity';
import { contactIdentitiesForRecord, type CrmRecord } from '@/services/crm-browser-store';
import { ContactSection } from './ContactSection';
import { ContactLinkDialog } from './ContactLinkDialog';

interface ContactMethodsProps {
  record?: CrmRecord;
  current?: CrmIdentityInput;
  name?: string;
  live: boolean;
  canChat: boolean;
  detailed?: boolean;
  readOnly?: boolean;
}

async function copy(value: string) {
  try {
    await navigator.clipboard.writeText(value);
    notify.success({ title: '已复制联系方式' });
  } catch {
    notify.error({ title: '请选中联系方式手动复制' });
  }
}

export function ContactMethods({
  record,
  current,
  name,
  live,
  canChat,
  detailed,
  readOnly,
}: ContactMethodsProps) {
  const [linking, setLinking] = useState(false);
  const stored = record ? contactIdentitiesForRecord(record) : [];
  const entries = new Map<string, CrmIdentityInput>(
    stored.map((item) => [contactIdentityToken(item), item]),
  );
  if (current?.externalValue) entries.set(contactIdentityToken(current), current);
  const primary = stored.find((item) => item.isPrimary) ?? stored[0];
  const anchor = current ?? (primary?.linkSource === 'derived' ? undefined : primary);
  const canLink =
    !readOnly &&
    (!live || canChat) &&
    (!!anchor?.externalValue || !!record) &&
    !anchor?.identityScope?.startsWith('zernio-legacy:');
  if (!detailed && !entries.size && !canLink) return null;
  return (
    <>
      <ContactSection
        title="联系方式"
        detailed={detailed}
        count={entries.size}
        action={(expand) =>
          canLink && (
            <Button
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              aria-haspopup="dialog"
              onClick={() => {
                expand();
                setLinking(true);
              }}
            >
              <Link2 />
              关联
            </Button>
          )
        }
      >
        <div className="grid min-w-0 gap-1.5">
          {[...entries].map(([key, item]) => {
            const channel = channelNames[item.channel] ?? item.channel;
            const value = displayValue(item);
            return (
              <div
                key={key}
                className="flex min-h-7 min-w-0 items-center gap-2.5 ps-1 text-(length:--font-size-ui)"
              >
                <MethodIcon channel={item.channel} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className={detailed ? 'text-xs text-muted-foreground' : 'sr-only'}>
                    {channel}
                  </span>
                  <span className="min-w-0 truncate select-all" title={channel + ' · ' + value}>
                    {value}
                  </span>
                </span>
                {detailed && item.channel === 'email' && (
                  <Button
                    aria-label={'写信给 ' + value}
                    size="icon-xs"
                    variant="ghost"
                    onClick={() =>
                      navigateTo(workspacePaths.mail + '?to=' + encodeURIComponent(value))
                    }
                  >
                    <MailPlus />
                  </Button>
                )}
                <ActionTooltip
                  label={'复制' + channel}
                  trigger={
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className="text-muted-foreground"
                      aria-label={'复制' + channel + ' ' + value}
                      onClick={() => void copy(value)}
                    >
                      <Copy />
                    </Button>
                  }
                />
              </div>
            );
          })}
          {!entries.size && <p className="text-xs text-muted-foreground">暂无联系方式</p>}
        </div>
      </ContactSection>
      {linking && canLink && (
        <ContactLinkDialog
          name={record?.name || name || ''}
          anchor={anchor}
          stored={stored}
          contactId={record?.id}
          live={live}
          canChat={canChat}
          close={() => setLinking(false)}
        />
      )}
    </>
  );
}
