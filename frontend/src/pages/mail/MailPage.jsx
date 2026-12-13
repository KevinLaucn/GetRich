import { MailWorkspace } from '@/features/mail/MailWorkspace';
import { Modal } from '@/components/common/Modal';
import { usesEmptyData, usesExampleData, usesLiveData } from '@/config/data-source';
import { LiveMailWorkspace } from '@/features/mail/LiveMailWorkspace';
import { canUseLocalNylasEndpoint } from '@/services/integrations/nylas';
import { navigateTo } from '@/lib/browser-navigation';
import { workspacePaths } from '@/config/page-paths';

export function MailPage({ tab, selectTab, onContactChange, suppressUnreadHints, profile }) {
  const example = usesExampleData(profile);
  const local = canUseLocalNylasEndpoint();
  const live = usesLiveData(profile);
  const workspace = (sourceNotice) => (
    <MailWorkspace
      view={tab}
      selectView={selectTab}
      Modal={Modal}
      onContactChange={onContactChange}
      showUnreadCount={!suppressUnreadHints && profile?.mailUnreadHintsEnabled !== false}
      notificationProfile={profile}
      example={example}
      sourceNotice={sourceNotice}
      onConnectAccount={
        live && local
          ? () => navigateTo(`${workspacePaths.settings}/connections?category=mail`)
          : undefined
      }
    />
  );
  if (live && local)
    return (
      <LiveMailWorkspace
        view={tab}
        selectView={selectTab}
        onContactChange={onContactChange}
        renderEmpty={workspace}
      />
    );
  return workspace(
    usesEmptyData(profile) || example
      ? undefined
      : '请在 Mac mini 本机打开邮件，局域网预览不读取真实邮件。',
  );
}
