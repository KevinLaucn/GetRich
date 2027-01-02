import type { ChannelConnection, ChatProviderKind } from '@/services/http-client';

/**
 * The server describes actual abilities for each connection. The legacy
 * defaults cover only the compatible v0.1.72 server, which predates these
 * additive fields. Unknown providers never inherit another adapter's abilities.
 */
export function chatCapabilities(connection: ChannelConnection) {
  const caps = connection.capabilities;
  const meta = connection.provider === 'meta';
  const zernio = connection.provider === 'zernio';
  const native = connection.provider === 'native_website';
  const instagram = meta && connection.channel === 'instagram';
  return {
    ...caps,
    manualSendReconciliation: caps.manualSendReconciliation ?? meta,
    internalMarkRead: caps.internalMarkRead ?? native,
    listArchived: caps.listArchived ?? (zernio || native),
    recentHistoryLimit: caps.recentHistoryLimit !== undefined ? caps.recentHistoryLimit :
      instagram && !caps.historyPagination ? 20 : null,
    unreadCounts: caps.unreadCounts ?? (zernio || native || (meta && connection.channel === 'facebook')),
  };
}

export function chatFileAccept(connection?: ChannelConnection): string {
  if (!connection?.capabilities.attachmentMaxBytes) return '';
  const { channel, capabilities } = connection;
  const native = channel === 'website';
  return [
    capabilities.imageAttachments && (native ? '.png,.jpg,.jpeg,.webp' : '.png,.jpg,.jpeg'),
    capabilities.videoAttachments && '.mp4',
    capabilities.audioAttachments && '.mp3,.m4a',
    capabilities.audioAttachments && (native || channel === 'whatsapp') && '.ogg,.opus',
    capabilities.audioAttachments && native && '.wav',
    capabilities.fileAttachments && channel !== 'instagram' && '.pdf,.txt',
    capabilities.fileAttachments && (native || channel === 'facebook') && '.zip',
  ].filter(Boolean).join(',');
}

export function chatProviderLabel(provider: ChatProviderKind): string {
  switch (provider) {
    case 'zernio': return 'Zernio';
    case 'meta': return 'Meta 官方';
    case 'native_website': return '独立站';
    case 'wechat_ilink': return '微信 Bot';
    default: return String(provider);
  }
}
