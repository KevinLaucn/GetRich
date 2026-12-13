import { useState } from 'react';
import { Database } from 'lucide-react';
import { SegmentedControl } from '@/components/common/SegmentedControl';
import { dataSourceOptions, normalizeDataSource } from '@/config/data-source';
import { SettingsGroup, SettingsRow } from '../components/SettingsGroup';

export function DataSourceSettings({ profile, updateProfile }) {
  const [saveError, setSaveError] = useState(false);
  return (
    <SettingsGroup
      id="settings-workspace-source"
      title="工作区数据"
      description="切换整个工作区的数据，不会删除记录或改变集成授权。"
      icon={Database}
    >
      <SettingsRow
        title="数据来源"
        description="空状态不加载业务记录；模拟数据用于演练；真实数据只使用已接入的来源。页面布局不变。"
      >
        <SegmentedControl
          label="工作区数据来源"
          items={dataSourceOptions}
          active={normalizeDataSource(profile?.dataSource)}
          select={(dataSource) => setSaveError(!updateProfile({ dataSource }))}
        />
        {saveError && <small role="status">未能保存，请重试。</small>}
      </SettingsRow>
    </SettingsGroup>
  );
}
