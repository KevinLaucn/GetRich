import { createHash } from 'node:crypto';

const select = 'SELECT * FROM facai.list_local_nylas_mail_accounts($1,$2)';
const selectWithSignatures = 'SELECT * FROM facai.list_local_nylas_signature_accounts($1,$2)';
const selectWithSettings = 'SELECT * FROM facai.list_local_nylas_mailbox_settings_accounts($1,$2)';
const upsert = 'SELECT facai.upsert_local_nylas_binding($1,$2,$3,$4,$5)';

export function createPostgresNylasStore(pool, credentials, { includeSignatures = true } = {}) {
  const { applicationId, region } = credentials;
  const revision = createHash('sha256').update(JSON.stringify(credentials)).digest('hex');
  async function saveAccount(database, { id, email, provider }) {
    await database.query(upsert, [applicationId, region, id, email, provider]);
  }
  return {
    async disconnectAccount(grant, email, revokeGrant) {
      const connection = await pool.connect();
      let failure;
      try {
        await connection.query('BEGIN');
        const scope = [applicationId, region, grant, email];
        const { rows: [account] } = await connection.query(
          'SELECT * FROM facai.lock_local_nylas_disconnect($1,$2,$3,$4)', scope,
        );
        if (!account) {
          await connection.query('ROLLBACK');
          return false;
        }
        if (!account.disconnected) {
          await revokeGrant();
          const { rows: [{ disconnected }] } = await connection.query(
            'SELECT facai.finish_local_nylas_disconnect($1,$2,$3,$4) AS disconnected', scope,
          );
          if (!disconnected) throw new Error('Mailbox binding changed during disconnect.');
        }
        await connection.query('COMMIT');
        return true;
      } catch (error) {
        try { await connection.query('ROLLBACK'); } catch (rollbackError) { failure = rollbackError; }
        throw error;
      } finally {
        connection.release(failure);
      }
    },
    async setMailboxSignature(grant, signatureHtml) {
      const { rows } = await pool.query(
        'SELECT facai.set_local_mailbox_signature($1,$2,$3,$4) AS signature',
        [applicationId, region, grant, signatureHtml],
      );
      return rows[0]?.signature ?? null;
    },
    async setSenderName(grant, senderName) {
      const { rows } = await pool.query(
        'SELECT facai.set_local_mail_sender_name($1,$2,$3,$4) AS name',
        [applicationId, region, grant, senderName],
      );
      return rows[0]?.name ?? null;
    },
    async setMailboxSenderDefaults(grant, { replyTo, aliases, defaultNewSignature, defaultReplySignature }) {
      const { rows } = await pool.query(
        'SELECT * FROM facai.set_local_mailbox_sender_defaults($1,$2,$3,$4,$5,$6,$7)',
        [applicationId, region, grant, replyTo, aliases, defaultNewSignature, defaultReplySignature],
      );
      return rows[0] ?? null;
    },
    async indexThreads(grant, providerThreads) {
      if (!providerThreads.length) return new Map();
      const { rows } = await pool.query(
        'SELECT external_id, local_id FROM facai.index_local_nylas_threads($1,$2,$3,$4)',
        [applicationId, region, grant, providerThreads],
      );
      return new Map(rows.map(({ external_id, local_id }) => [external_id, local_id]));
    },
    async resolveThread(id) {
      const { rows } = await pool.query(
        'SELECT grant_ref, external_id FROM facai.resolve_local_nylas_thread($1,$2,$3)',
        [applicationId, region, id],
      );
      return rows[0] ?? null;
    },
    async read() {
      let accounts;
      try {
        ({ rows: accounts } = await pool.query(includeSignatures ? selectWithSettings : select, [applicationId, region]));
      } catch (error) {
        // Preserve existing mailbox access during a rolling upgrade. A worker
        // intentionally has only the old, signature-free projection.
        if (error?.code !== '42883' && error?.code !== '42501') throw error;
        try {
          ({ rows: accounts } = await pool.query(includeSignatures ? selectWithSignatures : select, [applicationId, region]));
        } catch (fallbackError) {
          if (fallbackError?.code !== '42883' && fallbackError?.code !== '42501') throw fallbackError;
          ({ rows: accounts } = await pool.query(select, [applicationId, region]));
        }
      }
      return {
        ...credentials,
        name: 'Nylas',
        environment: null,
        revision,
        callback: accounts.length ? 'registered' : 'unknown',
        accounts,
      };
    },
    async bindAccount(account, expectedRevision) {
      if (expectedRevision !== revision) throw new Error('Configuration changed.');
      await saveAccount(pool, account);
    },
    async importAccounts(accounts) {
      const connection = await pool.connect();
      try {
        await connection.query('BEGIN');
        for (const account of accounts) await saveAccount(connection, account);
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        connection.release();
      }
    },
  };
}
