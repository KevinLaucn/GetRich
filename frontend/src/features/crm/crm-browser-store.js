import { people } from '../../services/demo-records.js';
import { usesEmptyData, usesExampleData } from '../../config/data-source.js';

export const defaultSources = [
  { id: 'etsy', name: 'ETSY' },
  { id: 'site', name: '独立站' },
  { id: 'pool', name: '公海' },
  { id: 'instagram', name: 'INS' },
  { id: 'whatsapp', name: 'WhatsApp' },
  { id: 'email', name: '邮件' },
];
const sourceByChannel = { Etsy: 'etsy', 独立站: 'site', 邮件: 'email' };
const initial = {
  sources: defaultSources,
  levels: [],
  contacts: people.map((person) => ({
    ...person,
    type: 'contact',
    sourceId: sourceByChannel[person.channel],
    companyId: `company-${person.id}`,
  })),
  companies: people.map((person) => ({
    ...person,
    id: `company-${person.id}`,
    type: 'company',
    sourceId: sourceByChannel[person.channel],
  })),
};
const exampleKey = 'fcj-crm-v1'; // Keep existing example edits intact.
const emptyCRM = Object.freeze({ sources: [], levels: [], contacts: [], companies: [] });
const snapshots = new Map();
const listeners = new Set();
export function crmStorageKey(profile, accountEmail) {
  if (usesEmptyData(profile)) return null;
  return usesExampleData(profile)
    ? exampleKey
    : `fcj-crm-live-v1:${encodeURIComponent(accountEmail.trim().toLowerCase())}`;
}

export function readCRM(key = exampleKey) {
  if (key === null) return emptyCRM;
  if (snapshots.has(key)) return snapshots.get(key);
  let snapshot = key === exampleKey ? initial : emptyCRM;
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (
      saved &&
      Array.isArray(saved.sources) &&
      Array.isArray(saved.contacts) &&
      Array.isArray(saved.companies)
    )
      snapshot = { ...saved, levels: Array.isArray(saved.levels) ? saved.levels : [] };
  } catch {
    // Fall back only within this source, never to examples in real mode.
  }
  snapshots.set(key, snapshot);
  return snapshot;
}
function refreshCRMFromOtherTab(event) {
  if (event.storageArea !== localStorage) return;
  if (event.key === null) snapshots.clear();
  else if (!snapshots.delete(event.key)) return;
  listeners.forEach((listener) => listener());
}

export const subscribeCRM = (listener) => {
  if (!listeners.size) globalThis.addEventListener?.('storage', refreshCRMFromOtherTab);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) globalThis.removeEventListener?.('storage', refreshCRMFromOtherTab);
  };
};
export function saveCRM(next, key = exampleKey) {
  if (key === null) throw new Error('空状态不保存业务记录');
  localStorage.setItem(key, JSON.stringify(next));
  snapshots.set(key, next);
  listeners.forEach((listener) => listener());
}
export function sourceName(crm, id) {
  return crm.sources.find((source) => source.id === id)?.name ?? '未设置';
}
export function validateSourceName(sources, name, id) {
  const value = name.trim();
  if (!value) return '请输入来源名称';
  if (
    value === '所有来源' ||
    sources.some((source) => source.id !== id && source.name.toLowerCase() === value.toLowerCase())
  )
    return '来源名称已存在';
  return '';
}
export function sourceInUse(crm, id) {
  return [...crm.contacts, ...crm.companies].some((record) => record.sourceId === id);
}
export function validateLevelName(levels, name, id) {
  const value = name.trim();
  if (!value) return '请输入等级名称';
  if (
    value === '未设置' ||
    levels.some((level) => level.id !== id && level.name.toLowerCase() === value.toLowerCase())
  )
    return '等级名称已存在';
  return '';
}
export function levelInUse(crm, id) {
  return [...crm.contacts, ...crm.companies].some((record) => record.levelId === id);
}
export function replaceCRMClassification(crm, key, items) {
  const validate = key === 'sources' ? validateSourceName : key === 'levels' ? validateLevelName : null;
  if (!validate) throw new Error('不支持此分类');
  const inUse = key === 'sources' ? sourceInUse : levelInUse;
  const ids = new Set(items.map(({ id }) => id));
  if (ids.size !== items.length) throw new Error('分类编号重复');
  if (crm[key].some(({ id }) => !ids.has(id) && inUse(crm, id)))
    throw new Error('分类仍有客户使用，不能删除');
  const next = items.map(({ id, name }) => ({ id, name: name.trim() }));
  for (const { id, name } of next) {
    const error = validate(next, name, id);
    if (error) throw new Error(error);
  }
  return { ...crm, [key]: next };
}
export function patchCRMRecords(crm, type, ids, field, value, ownerOptions = []) {
  if (!['contact', 'company'].includes(type)) throw new Error('客户类型无效');
  const choices =
    field === 'sourceId'
      ? crm.sources
      : field === 'levelId'
        ? crm.levels
        : field === 'owner'
          ? ownerOptions
          : null;
  if (!choices) throw new Error('不支持此批量操作');
  if (value !== null && !choices.some((item) => (item.id ?? item.value) === value))
    throw new Error('所选配置已不存在，请重新选择');
  if (field === 'sourceId' && value === null) throw new Error('请选择来源');
  const collection = type === 'company' ? 'companies' : 'contacts';
  const selected = new Set(ids);
  return {
    ...crm,
    [collection]: crm[collection].map((row) =>
      selected.has(row.id) ? { ...row, [field]: value } : row,
    ),
  };
}
export function crmRows(crm, type) {
  return (type === 'company' ? crm.companies : crm.contacts).map((record) => ({
    ...record,
    channel: sourceName(crm, record.sourceId),
    level: record.levelId
      ? crm.levels?.find((level) => level.id === record.levelId)?.name
      : record.levelId === null
        ? undefined
        : record.level,
    company:
      type === 'company'
        ? record.name
        : crm.companies.find((company) => company.id === record.companyId)?.name,
    contactCount:
      type === 'company'
        ? crm.contacts.filter((contact) => contact.companyId === record.id).length
        : undefined,
  }));
}
