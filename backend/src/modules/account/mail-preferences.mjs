export function createAccountMailPreferencesStore(pool) {
  function browserShape({
    remote_images_enabled,
    remote_images_mode,
    open_tracking_enabled,
    block_trackers_enabled,
    mail_notifications_enabled,
    mail_notification_scope,
    mail_notification_preview,
    mail_notification_sound,
    quiet_hours_enabled,
    quiet_hours_start,
    quiet_hours_end,
    browser_notifications_enabled,
    default_send_account,
    default_reply_mode,
    undo_send_seconds,
    auto_archive_on_send,
    blocked_senders,
  }) {
    const mode = ['manual', 'always', 'never'].includes(remote_images_mode)
      ? remote_images_mode
      : remote_images_enabled
        ? 'always'
        : 'manual';
    return {
      mailRemoteImagesEnabled: mode === 'always',
      mailRemoteImagesMode: mode,
      mailOpenTrackingEnabled: open_tracking_enabled,
      mailBlockTrackersEnabled: block_trackers_enabled !== false,
      mailNotificationsEnabled: mail_notifications_enabled !== false,
      mailNotificationScope: typeof mail_notification_scope === 'string' && mail_notification_scope
        ? mail_notification_scope
        : 'all',
      mailNotificationPreview: mail_notification_preview !== false,
      mailNotificationSound: mail_notification_sound === true,
      quietHoursEnabled: quiet_hours_enabled === true,
      quietHoursStart: typeof quiet_hours_start === 'string' && quiet_hours_start ? quiet_hours_start : '22:00',
      quietHoursEnd: typeof quiet_hours_end === 'string' && quiet_hours_end ? quiet_hours_end : '08:00',
      browserNotificationsEnabled: browser_notifications_enabled === true,
      mailDefaultSendAccount: typeof default_send_account === 'string' && default_send_account
        ? default_send_account
        : 'primary',
      mailDefaultReplyMode: default_reply_mode === 'replyAll' ? 'replyAll' : 'reply',
      mailUndoSendSeconds: [0, 3, 5, 10].includes(undo_send_seconds) ? undo_send_seconds : 5,
      mailAutoArchiveOnSend: auto_archive_on_send !== false,
      mailBlockedSenders: Array.isArray(blocked_senders)
        ? blocked_senders
            .filter((item) => item && typeof item.email === 'string' && item.email.includes('@'))
            .map((item) => ({
              email: item.email.trim().toLowerCase(),
              name: typeof item.name === 'string' ? item.name.trim() : '',
              blockedAt: typeof item.blockedAt === 'string' ? item.blockedAt : '',
            }))
        : [],
    };
  }
  return {
    async read(subject) {
      for (const fn of [
        'read_local_account_mail_preferences_v6',
        'read_local_account_mail_preferences_v5',
        'read_local_account_mail_preferences_v4',
        'read_local_account_mail_preferences_v3',
        'read_local_account_mail_preferences_v2',
        'read_local_account_mail_preferences',
      ]) {
        try {
          const { rows } = await pool.query(`SELECT * FROM facai.${fn}($1)`, [subject]);
          return browserShape(rows[0]);
        } catch (error) {
          if ((error?.code !== '42883' && error?.code !== '42501') || fn === 'read_local_account_mail_preferences') {
            throw error;
          }
        }
      }
    },
    async update(subject, patch) {
      const mode = ['manual', 'always', 'never'].includes(patch.mailRemoteImagesMode)
        ? patch.mailRemoteImagesMode
        : typeof patch.mailRemoteImagesEnabled === 'boolean'
          ? patch.mailRemoteImagesEnabled
            ? 'always'
            : 'manual'
          : null;
      const blockTrackers =
        typeof patch.mailBlockTrackersEnabled === 'boolean' ? patch.mailBlockTrackersEnabled : null;
      const blockedSendersJson = Array.isArray(patch.mailBlockedSenders)
        ? JSON.stringify(
            patch.mailBlockedSenders
              .filter((item) => item && typeof item.email === 'string' && item.email.includes('@'))
              .slice(0, 500)
              .map((item) => ({
                email: item.email.trim().toLowerCase(),
                name: typeof item.name === 'string' ? item.name.trim().slice(0, 128) : '',
                blockedAt: typeof item.blockedAt === 'string' ? item.blockedAt.slice(0, 64) : '',
              })),
          )
        : null;
      try {
        const { rows } = await pool.query(
          'SELECT * FROM facai.update_local_account_mail_preferences_v6($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb)',
          [
            subject,
            mode,
            patch.mailOpenTrackingEnabled ?? null,
            blockTrackers,
            patch.mailNotificationsEnabled ?? null,
            patch.mailNotificationScope ?? null,
            patch.mailNotificationPreview ?? null,
            patch.mailNotificationSound ?? null,
            patch.quietHoursEnabled ?? null,
            patch.quietHoursStart ?? null,
            patch.quietHoursEnd ?? null,
            patch.browserNotificationsEnabled ?? null,
            patch.mailDefaultSendAccount ?? null,
            patch.mailDefaultReplyMode ?? null,
            patch.mailUndoSendSeconds ?? null,
            patch.mailAutoArchiveOnSend ?? null,
            blockedSendersJson,
          ],
        );
        return browserShape(rows[0]);
      } catch (error) {
        if (error?.code !== '42883' && error?.code !== '42501') throw error;
        try {
          const { rows } = await pool.query(
            'SELECT * FROM facai.update_local_account_mail_preferences_v5($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)',
            [
              subject,
              mode,
              patch.mailOpenTrackingEnabled ?? null,
              blockTrackers,
              patch.mailNotificationsEnabled ?? null,
              patch.mailNotificationScope ?? null,
              patch.mailNotificationPreview ?? null,
              patch.mailNotificationSound ?? null,
              patch.quietHoursEnabled ?? null,
              patch.quietHoursStart ?? null,
              patch.quietHoursEnd ?? null,
              patch.browserNotificationsEnabled ?? null,
              patch.mailDefaultSendAccount ?? null,
              patch.mailDefaultReplyMode ?? null,
              patch.mailUndoSendSeconds ?? null,
              patch.mailAutoArchiveOnSend ?? null,
            ],
          );
          return browserShape(rows[0]);
        } catch (v5Error) {
          if (v5Error?.code !== '42883' && v5Error?.code !== '42501') throw v5Error;
        }
        try {
          const { rows } = await pool.query(
            'SELECT * FROM facai.update_local_account_mail_preferences_v4($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
            [
              subject,
              mode,
              patch.mailOpenTrackingEnabled ?? null,
              blockTrackers,
              patch.mailNotificationsEnabled ?? null,
              patch.mailNotificationScope ?? null,
              patch.mailNotificationPreview ?? null,
              patch.mailNotificationSound ?? null,
              patch.quietHoursEnabled ?? null,
              patch.quietHoursStart ?? null,
              patch.quietHoursEnd ?? null,
              patch.browserNotificationsEnabled ?? null,
            ],
          );
          return browserShape(rows[0]);
        } catch (fallbackError) {
          if (fallbackError?.code !== '42883' && fallbackError?.code !== '42501') throw fallbackError;
          const legacyImages = mode === null ? null : mode === 'always';
          const { rows } = await pool.query(
            'SELECT * FROM facai.update_local_account_mail_preferences($1,$2,$3)',
            [subject, legacyImages, patch.mailOpenTrackingEnabled ?? null],
          );
          return browserShape(rows[0]);
        }
      }
    },
  };
}
