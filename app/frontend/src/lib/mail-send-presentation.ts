/** Presentation only: provider/job evidence controls the send state, never this copy. */
export type SendEvidenceState = 'pending' | 'running' | 'sent' | 'failed' | 'cancelled' | 'unconfirmed';
export type SendFailureCategory = 'waiting' | 'not_sent' | 'unknown' | 'accepted' | 'cancelled';
export type DraftPersistenceEvidence = 'saved' | 'unsaved' | 'unknown';

const rejectedReasons: Record<string, string> = {
  invalid_mail_input: '请检查收件人、主题和附件。',
  mail_recipient_visibility_conflict: '同一邮箱同时出现在公开收件人与密送中，请确认其可见范围。',
  mail_size_limit: '邮件和附件超过大小限制，请减少附件。',
  mail_reply_unavailable: '无法核对原邮件，请重新打开原邮件。',
  mail_send_alias_unverified: '发件别名未验证，请选择已验证的别名或主邮箱。',
  mail_send_alias_lookup_failed: '暂时无法核实发件别名，请稍后检查。',
  mail_not_connected: '发件邮箱未连接，请检查邮箱授权。',
  mail_tracking_unavailable: '邮件跟踪暂不可用，请关闭跟踪或稍后检查。',
  integration_disabled: '邮件服务已停用，请重新启用 Gmail。',
  login_required: '登录已失效，请重新登录。',
  request_not_allowed: '请求未被允许，请检查连接设置。',
  mail_draft_send_active: '此草稿已有发送记录，请先核对该记录。',
  mail_draft_conflict: '邮箱中的草稿已经更改，请刷新并核实草稿内容。',
  mail_draft_not_found: '邮箱中的草稿已不存在，请核实本地内容。',
  identity_changed_reauth_required: '发件邮箱授权已变更，请核实草稿和发件邮箱。',
  mail_draft_check_unavailable: '暂时无法核对邮箱草稿，请稍后检查。',
  mail_send_intent_released: '原发送申请已取消。',
  provider_auth: '邮箱授权失效或权限不足，请重新授权。',
  provider_configuration_invalid: 'Google Cloud 应用凭据配置有误，请检查 Gmail 集成设置。',
  provider_not_found: '找不到发件邮箱或邮件，请检查邮箱连接。',
  provider_limit: '邮箱服务限流，请稍后检查。',
  database_unavailable: '服务端数据库暂不可用，请稍后检查。',
  invalid_response: '邮箱服务返回的数据不完整，请核对后再操作。',
  send_preflight_interrupted: '发送准备多次中断，尚未提交给邮箱服务。',
};

export function mailSendRejectionReason(code?: string | null): string | undefined {
  return code ? rejectedReasons[code] : undefined;
}

const rejectedTitles: Record<string, string> = {
  provider_auth: '邮箱授权已失效',
  identity_changed_reauth_required: '发件邮箱授权已变更',
  mail_draft_not_found: '云端草稿已不存在',
  mail_draft_conflict: '草稿内容已发生变化',
  mail_send_alias_unverified: '发件地址尚未验证',
  mail_recipient_visibility_conflict: '收件人存在重复',
  mail_size_limit: '邮件超过发送大小限制',
  provider_limit: '邮箱服务限流，邮件未发送',
};

export function mailSendPresentation(
  state: SendEvidenceState,
  code?: string | null,
  draft: DraftPersistenceEvidence = 'unknown',
): { category: SendFailureCategory; title: string; detail: string | null; actionLabel?: string; settingsHref?: string } {
  if (state === 'sent') {
    if (code === 'mail_sent_archive_pending') return {
      category: 'accepted', title: '发送已受理，归档尚未确认',
      detail: '正在核对原邮件的归档状态，无须重新发送。', actionLabel: '查看发送记录',
    };
    if (code === 'mail_sent_archive_failed') return {
      category: 'accepted', title: '发送已受理，归档未完成',
      detail: '请检查原邮件是否需要手动归档，无须重新发送。', actionLabel: '查看发送记录',
    };
    return { category: 'accepted', title: '邮箱服务已受理', detail: null };
  }
  if (state === 'unconfirmed' && code === 'send_accepted_unconfirmed') return {
    category: 'accepted', title: '邮箱服务已受理，需人工核对已发送箱',
    detail: '自动核对已结束，请在邮箱的「已发送」中人工核实。不要再次发送。', actionLabel: '查看发送记录',
  };
  if (state === 'unconfirmed' && code === 'send_unconfirmed') return {
    category: 'unknown', title: '发送结果需人工核对',
    detail: '自动核对已结束，发送结果未知。请在邮箱的「已发送」中人工核实，不要再次发送。', actionLabel: '查看发送记录',
  };
  if (state === 'unconfirmed' && code === 'send_accepted_reconciling') return {
    category: 'accepted', title: '邮箱服务已受理，已发送箱待核对',
    detail: '邮箱服务已接受邮件，但尚未核实已发送箱记录。请勿再次发送。', actionLabel: '查看发送记录',
  };
  if (state === 'unconfirmed') return {
    category: 'unknown', title: '发送结果待核对',
    detail: '请与邮箱的「已发送」核对。这条记录不会自动重发。', actionLabel: '查看发送记录',
  };
  if (state === 'cancelled') return { category: 'cancelled', title: '已撤销发送', detail: null };
  if (state === 'failed') {
    const reason = mailSendRejectionReason(code) ?? '邮件未提交成功，请检查发送记录。';
    const draftDetail = draft === 'saved' ? '草稿已保留，可核对后重新发送。'
      : draft === 'unsaved' ? '草稿尚未保存，请先复制本次修改，避免丢失内容。' : null;
    const reconnect = draft === 'saved' && (code === 'provider_auth' || code === 'mail_not_connected');
    return {
      category: 'not_sent', title: (code && rejectedTitles[code]) || '邮件未发送',
      detail: [reason, draftDetail].filter(Boolean).join(' '),
      actionLabel: reconnect ? '重新授权' : draft === 'saved' ? '打开草稿' : '查看发送记录',
      ...(reconnect ? { settingsHref: '/app/settings/mail' } : {}),
    };
  }
  const detail = code === 'provider_auth_retry' ? '邮箱凭据已刷新，等待安全重试一次。'
    : code === 'database_unavailable' ? '服务暂时无法读取数据库，等待安全恢复。'
    : code === 'provider_limit' ? '邮箱服务限流，等待服务端恢复。'
    : code ? '系统正在检查发送状态，不会因再次查看而重新提交邮件。' : null;
  return { category: 'waiting', title: state === 'running' ? '正在发送' : '等待发送', detail };
}
