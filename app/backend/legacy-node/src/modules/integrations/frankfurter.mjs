import { fetchFrankfurterRates } from '../../integrations/frankfurter/client.mjs';

export async function verifyFrankfurterRates({ base, quotes, signal, readRates = fetchFrankfurterRates, now = Date.now }) {
  const checkedAt = new Date(now()).toISOString();
  const required = [...new Set(quotes)].filter((quote) => quote !== base);
  const empty = { state: 'error', checkedAt, sampleDate: '', sampleRates: [] };
  if (!required.length) return { ...empty, message: '请选择至少一种不同于基准货币的资产。' };
  try {
    const data = await readRates({ base, quotes: required, signal });
    const pairs = new Map();
    for (const row of Array.isArray(data) ? data : []) {
      if (row?.base !== base || !required.includes(row.quote) ||
          typeof row.rate !== 'number' || !Number.isFinite(row.rate) || row.rate <= 0 ||
          !/^\d{4}-\d{2}-\d{2}$/.test(row.date ?? '')) continue;
      if (!pairs.has(row.quote) || pairs.get(row.quote).date < row.date) pairs.set(row.quote, row);
    }
    const valid = required.map((code) => pairs.get(code)).filter(Boolean);
    const missing = required.filter((code) => !pairs.has(code));
    return {
      state: missing.length ? 'error' : 'healthy',
      checkedAt,
      sampleDate: valid.map(({date}) => date).sort()[0] ?? '',
      sampleRates: valid.slice(0, 10).map(({ quote, rate }) => ({ quote, rate })),
      message: missing.length
        ? '缺少有效参考汇率：' + missing.join('、')
        : '已验证所选的 ' + valid.length + ' 组参考汇率。',
    };
  } catch {
    return { ...empty, message: '无法读取 Frankfurter 参考汇率，请稍后重试。' };
  }
}

export const DEFAULT_FRANKFURTER_SETTINGS = {
  enabled: false,
  baseCurrency: 'CNY',
  enabledAssets: ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'XAU'],
  syncFrequency: 'hourly',
  lastStatus: 'unverified',
  lastCheckedAt: null,
};

function normalizeAssets(list) {
  if (!Array.isArray(list)) return [...DEFAULT_FRANKFURTER_SETTINGS.enabledAssets];
  const seen = new Set();
  const result = [];
  for (const code of list) {
    if (typeof code !== 'string') continue;
    const upper = code.trim().toUpperCase();
    if (/^[A-Z0-9]{2,10}$/.test(upper) && !seen.has(upper)) {
      seen.add(upper);
      result.push(upper);
    }
  }
  return result;
}

function normalizeSettings(row) {
  if (!row) return { ...DEFAULT_FRANKFURTER_SETTINGS };
  return {
    enabled: row.enabled === true,
    baseCurrency:
      typeof row.base_currency === 'string' && row.base_currency
        ? row.base_currency.toUpperCase()
        : typeof row.baseCurrency === 'string' && row.baseCurrency
          ? row.baseCurrency.toUpperCase()
          : DEFAULT_FRANKFURTER_SETTINGS.baseCurrency,
    enabledAssets: normalizeAssets(row.enabled_assets ?? row.enabledAssets),
    syncFrequency: ['15m', 'hourly', '6h', 'daily'].includes(
      row.sync_frequency ?? row.syncFrequency,
    )
      ? (row.sync_frequency ?? row.syncFrequency)
      : DEFAULT_FRANKFURTER_SETTINGS.syncFrequency,
    lastStatus: ['healthy', 'error', 'unverified'].includes(row.last_status ?? row.lastStatus)
      ? (row.last_status ?? row.lastStatus)
      : 'unverified',
    lastCheckedAt: row.last_checked_at
      ? new Date(row.last_checked_at).toISOString()
      : (row.lastCheckedAt ?? null),
  };
}

export function createFrankfurterService({ pool = null, healthCheckImpl = verifyFrankfurterRates } = {}) {
  const memoryStore = new Map();
  async function readRecord(subject) {
    if (!pool) {
      return memoryStore.get(subject);
    }
    const { rows } = await pool.query(
      `SELECT enabled, base_currency, enabled_assets, sync_frequency, last_status, last_checked_at,
              updated_at::text AS revision
         FROM facai.frankfurter_settings WHERE subject = $1`,
      [subject],
    );
    return rows[0];
  }

  async function read(subject) {
    return normalizeSettings(await readRecord(subject));
  }

  async function updateIfUnchanged(subject, previous, patch, signal) {
    const next = normalizeSettings({
      ...normalizeSettings(previous),
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(typeof patch.baseCurrency === 'string' && patch.baseCurrency
        ? { baseCurrency: patch.baseCurrency }
        : {}),
      ...(Array.isArray(patch.enabledAssets) ? { enabledAssets: patch.enabledAssets } : {}),
      ...(typeof patch.syncFrequency === 'string' && patch.syncFrequency
        ? { syncFrequency: patch.syncFrequency }
        : {}),
      lastStatus: 'unverified',
      lastCheckedAt: null,
    });

    if (next.enabled) {
      const probe = await healthCheckImpl({
        base: next.baseCurrency, quotes: next.enabledAssets, signal,
      });
      next.lastStatus = probe.state;
      next.lastCheckedAt = probe.checkedAt;
    }

    if (!pool) {
      if (memoryStore.get(subject) !== previous) return null;
      memoryStore.set(subject, next);
      return next;
    }

    const { rows } = await pool.query(
      `
      INSERT INTO facai.frankfurter_settings AS settings (
        subject, enabled, base_currency, enabled_assets, sync_frequency, last_status, last_checked_at, updated_at
      ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, NOW())
      ON CONFLICT (subject) DO UPDATE SET
        enabled = EXCLUDED.enabled,
        base_currency = EXCLUDED.base_currency,
        enabled_assets = EXCLUDED.enabled_assets,
        sync_frequency = EXCLUDED.sync_frequency,
        last_status = EXCLUDED.last_status,
        last_checked_at = EXCLUDED.last_checked_at,
        updated_at = GREATEST(clock_timestamp(), settings.updated_at + interval '1 microsecond')
      WHERE settings.updated_at = $8::timestamptz
      RETURNING enabled, base_currency, enabled_assets, sync_frequency, last_status, last_checked_at
      `,
      [
        subject,
        next.enabled,
        next.baseCurrency,
        JSON.stringify(next.enabledAssets),
        next.syncFrequency,
        next.lastStatus,
        next.lastCheckedAt,
        previous?.revision ?? null,
      ],
    );
    return rows[0] ? normalizeSettings(rows[0]) : null;
  }

  async function update(subject, patch = {}, signal) {
    // Reapply the PATCH to the latest state if another tab saved while the provider probe ran.
    // No DB lock is held across the upstream request.
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      const previous = await readRecord(subject);
      const result = await updateIfUnchanged(subject, previous, patch, signal);
      if (result) return result;
    }
    return null;
  }

  async function test(subject, input = {}, signal) {
    const current = await read(subject);
    const base =
      typeof input.baseCurrency === 'string' && input.baseCurrency
        ? input.baseCurrency.toUpperCase()
        : current.baseCurrency;
    const quotes = Array.isArray(input.enabledAssets)
      ? normalizeAssets(input.enabledAssets)
      : current.enabledAssets;
    return healthCheckImpl({ base, quotes, signal });
  }

  return { read, update, test };
}
