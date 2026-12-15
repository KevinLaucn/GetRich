export type DataSourceMode = 'empty' | 'sample' | 'live';

export interface DataSourceOption {
  readonly value: DataSourceMode;
  readonly label: string;
}

export interface DataSourceProfile {
  dataSource?: unknown;
}

export const dataSourceOptions: readonly DataSourceOption[] = Object.freeze([
  { value: 'empty', label: '空状态' },
  { value: 'sample', label: '模拟数据' },
  { value: 'live', label: '真实数据' },
]);

export const defaultDataSource: DataSourceMode = 'sample';

export function normalizeDataSource(value: unknown): DataSourceMode {
  return dataSourceOptions.find((option) => option.value === value)?.value ?? defaultDataSource;
}

export function usesExampleData(profile?: DataSourceProfile | null): boolean {
  return normalizeDataSource(profile?.dataSource) === defaultDataSource;
}

export const usesEmptyData = (profile?: DataSourceProfile | null): boolean =>
  normalizeDataSource(profile?.dataSource) === 'empty';
export const usesLiveData = (profile?: DataSourceProfile | null): boolean =>
  normalizeDataSource(profile?.dataSource) === 'live';
