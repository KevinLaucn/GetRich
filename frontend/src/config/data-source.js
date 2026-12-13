export const dataSourceOptions = Object.freeze([
  { value: 'empty', label: '空状态' },
  { value: 'sample', label: '模拟数据' },
  { value: 'live', label: '真实数据' },
]);

export const defaultDataSource = 'sample';

export function normalizeDataSource(value) {
  return dataSourceOptions.find((option) => option.value === value)?.value ?? defaultDataSource;
}

export function usesExampleData(profile) {
  return normalizeDataSource(profile?.dataSource) === defaultDataSource;
}

export const usesEmptyData = (profile) => normalizeDataSource(profile?.dataSource) === 'empty';
export const usesLiveData = (profile) => normalizeDataSource(profile?.dataSource) === 'live';
