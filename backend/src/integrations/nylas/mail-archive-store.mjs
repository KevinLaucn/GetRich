export function createMailArchiveStore(pool) {
  const scope = (settings, account) => [settings.applicationId, settings.region, account.id];
  async function result(sql, settings, account, ...params) {
    const { rows } = await pool.query(sql, [...scope(settings, account), ...params]);
    return rows;
  }
  async function compatible(sql, settings, account, ...params) {
    try {
      const rows = await result(sql, settings, account, ...params);
      return rows[0]?.value ?? null;
    } catch (error) {
      // Deploy the migration before switching reads; old databases keep the live fallback.
      if (error?.code !== '42883') throw error;
      return null;
    }
  }
  return {
    async listThreads(settings, account, view, before) {
      return compatible('SELECT facai.list_local_mail_threads($1,$2,$3,$4,$5,$6) AS value',
        settings, account, view, before?.sortAt ?? null, before?.localId ?? null);
    },
    async threadPage(settings, account, thread, before) {
      return compatible('SELECT facai.read_local_mail_thread_page($1,$2,$3,$4,$5,$6) AS value',
        settings, account, thread, before?.sortAt ?? null, before?.localId ?? null);
    },
    async saveFolderRoles(settings, account, folders) {
      const known = [...new Map(folders.filter((row) => id(row?.id)).map((row) => [row.id, {
        id: row.id,
        attributes: [...new Set(Array.isArray(row.attributes) ? row.attributes
          .filter((value) => typeof value === 'string' && /^\\[a-z]{2,20}$/i.test(value))
          .map((value) => value.toLowerCase()) : [])],
      }])).values()].filter((row) => row.attributes.length);
      if (known.length) await compatible('SELECT facai.save_local_mail_folder_roles($1,$2,$3,$4::jsonb)',
        settings, account, JSON.stringify(known));
    },
    async patchThread(settings, account, thread, observed, { unread = null, removeFolder = null }) {
      await compatible('SELECT facai.patch_local_mail_thread($1,$2,$3,$4,$5,$6,$7)',
        settings, account, thread, observed, unread, removeFolder);
    },
    async status(settings, account) {
      const rows = await result(
        'SELECT facai.status_local_mail_archive($1,$2,$3) AS value',
        settings,
        account,
      );
      return rows[0]?.value ?? {};
    },
    async claim(settings, account, token) {
      const rows = await result(
        'SELECT facai.claim_local_mail_archive($1,$2,$3,$4) AS value',
        settings,
        account,
        token,
      );
      return rows[0]?.value ?? null;
    },
    async commit(settings, account, token, state) {
      const rows = await result(
        'SELECT facai.commit_local_mail_archive($1,$2,$3,$4,$5) AS value',
        settings,
        account,
        token,
        state,
      );
      return rows[0]?.value === true;
    },
    async retry(settings, account) {
      await result('SELECT facai.retry_local_mail_archive($1,$2,$3)', settings, account);
    },
    async requestRepair(settings, account) {
      const rows = await result('SELECT facai.request_local_mail_archive_repair($1,$2,$3) AS value', settings, account);
      return rows[0]?.value === true;
    },
    async existing(settings, account, refs) {
      const rows = await result(
        'SELECT facai.local_mail_archive_message_refs($1,$2,$3,$4) AS ref',
        settings,
        account,
        refs,
      );
      return new Set(rows.map(({ ref }) => ref));
    },
    async missing(settings, account, sweep) {
      const rows = await result(
        'SELECT facai.missing_local_mail_archive($1,$2,$3,$4) AS ref',
        settings,
        account,
        sweep,
      );
      return rows.map(({ ref }) => ref);
    },
    async markMissing(settings, account, ref, sweep) {
      await result(
        'SELECT facai.mark_local_mail_archive_missing($1,$2,$3,$4,$5)',
        settings,
        account,
        ref,
        sweep,
      );
    },
    async read(settings, account, thread, id) {
      const rows = await result(
        'SELECT facai.read_local_mail_archive($1,$2,$3,$4,$5) AS value',
        settings,
        account,
        thread,
        id,
      );
      return rows[0]?.value ?? null;
    },
    async write(settings, account, data, observed, sweep = null) {
      await result(
        'SELECT facai.write_local_mail_archive($1,$2,$3,$4,$5,$6)',
        settings,
        account,
        archiveMessageRow(data, account),
        observed,
        sweep,
      );
    },
  };
}

const id = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\0');
const metadata = (value) => (typeof value === 'string' ? value.replaceAll('\0', '') : undefined);
export function archiveMessageRow(row, account) {
  // Provider JSON is data, never instructions. Only the known message fields are stored.
  // A NUL has no representation in PostgreSQL text; preserve all other Unicode / markup.
  if (!id(row?.id) || !id(row?.thread_id)) throw new Error('Invalid archived mail identity');
  const fields = {};
  for (const role of ['from', 'to', 'cc', 'bcc', 'reply_to']) {
    if (Array.isArray(row[role]))
      fields[role] = row[role].map((entry) => ({
        name: metadata(entry?.name),
        email: metadata(entry?.email),
      }));
  }
  if (Array.isArray(row.attachments))
    fields.attachments = row.attachments
      .filter((entry) => id(entry?.id))
      .map((entry) => ({
        id: entry.id,
        filename: metadata(entry.filename),
        content_type: metadata(entry.content_type),
        size: Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : undefined,
        is_inline:
          entry.is_inline === true || /^inline(?:;|$)/i.test(entry.content_disposition ?? ''),
        content_id: metadata(entry.content_id)?.trim().replace(/^<|>$/g, ''),
        content_disposition: metadata(entry.content_disposition),
      }));
  return {
    ...fields,
    id: row.id,
    thread_id: row.thread_id,
    subject: metadata(row.subject),
    snippet: metadata(row.snippet),
    body: metadata(row.body),
    date:
      Number.isSafeInteger(row.date) && row.date > 0 && row.date < 253402300800
        ? row.date
        : undefined,
    unread: typeof row.unread === 'boolean' ? row.unread : undefined,
    starred: typeof row.starred === 'boolean' ? row.starred : undefined,
    folders: Array.isArray(row.folders) ? row.folders.filter(id) : undefined,
    direction: fields.from?.length
      ? fields.from.some((x) => x.email?.toLowerCase() === account.email?.toLowerCase())
        ? 'outbound'
        : 'inbound'
      : undefined,
  };
}
