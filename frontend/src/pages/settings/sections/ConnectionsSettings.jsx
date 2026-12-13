import { useSyncExternalStore } from 'react';
import {
  WorkspaceTabs,
  WorkspaceTabPanel,
  WorkspaceTabList,
  WorkspaceTab,
} from '@/components/common/WorkspaceTabs';
import { navigateTo, subscribeToPath } from '@/lib/browser-navigation';
import {
  integrationCategories,
  integrationCategoryFromLocation,
  listIntegrationStatuses,
} from '@/services/integrations';
import { IntegrationCard } from '@/features/integrations/IntegrationCard';
import { settingsSectionPath } from '../settings-sections';

const readSearch = () => window.location.search;

function selectCategory(category) {
  const directory = settingsSectionPath('connections');
  navigateTo(
    category === 'all' ? directory : `${directory}?category=${encodeURIComponent(category)}`,
  );
}

export function ConnectionsSettings({ section }) {
  const search = useSyncExternalStore(subscribeToPath, readSearch);
  const selected = integrationCategoryFromLocation(section, search);

  return (
    <WorkspaceTabs
      value={selected}
      onValueChange={selectCategory}
      className="@container min-w-0 gap-4"
    >
      <WorkspaceTabList density="comfortable" aria-label="集成分类" className="max-w-full">
        {integrationCategories.map(({ id, label }) => (
          <WorkspaceTab key={id} value={id}>
            {label}
          </WorkspaceTab>
        ))}
      </WorkspaceTabList>
      {integrationCategories.map(({ id }) => (
        <WorkspaceTabPanel key={id} value={id}>
          <div className="grid grid-cols-1 gap-5 @sm:grid-cols-2 @2xl:grid-cols-3">
            {selected === id &&
              listIntegrationStatuses(id).map((app) => <IntegrationCard key={app.id} app={app} />)}
          </div>
        </WorkspaceTabPanel>
      ))}
    </WorkspaceTabs>
  );
}
