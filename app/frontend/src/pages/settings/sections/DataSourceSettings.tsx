import { Database } from 'lucide-react';
import type { LocalProfile } from '@/app/App';
import { notify } from '@/components/common/notifications';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { dataSourceOptions, normalizeDataSource } from '@/config/data-source';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

export interface DataSourceSettingsProps {
  profile: LocalProfile;
  updateProfile: (patch: Partial<LocalProfile>) => boolean;
}

export function DataSourceSettings({ profile, updateProfile }: DataSourceSettingsProps) {
  return (
    <SettingsGroup
      id="settings-workspace-source"
      title="工作区数据"
      description="切换整个工作区的数据，不会删除记录或改变集成授权。"
      icon={Database}
    >
      <SettingsRow
        title="数据来源"
        description="空状态不加载记录；模拟数据用于演练；真实数据不填充样例。尚未接入服务器的客户资料仍只保存在当前浏览器。"
      >
        <SegmentedControl
          label="工作区数据来源"
          items={dataSourceOptions}
          active={normalizeDataSource(profile?.dataSource)}
          select={(dataSource: string) => {
            if (!updateProfile({ dataSource })) notify.error({ title: '未能保存数据来源，请重试' });
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
