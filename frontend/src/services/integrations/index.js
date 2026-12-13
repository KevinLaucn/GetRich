import { integrationCategories, integrationProviders } from '../../config/integrations/index.js';

export { integrationCategories };
export { checkIntegrationDraft, createIntegrationDraft } from './draft.js';

export function integrationCategoryFromLocation(section, search) {
  if (section === 'shipping') return 'shipping';
  const category = new URLSearchParams(search).get('category');
  return integrationCategories.some(({ id }) => category === id) ? category : 'all';
}

export function listIntegrationStatuses(category = 'all') {
  return integrationProviders
    .filter((entry) => category === 'all' || entry.category === category)
    .map(({ id, category, name, purpose, homepage }) => ({
      id,
      category,
      name,
      purpose,
      homepage,
      connectionStatus: 'not_connected',
    }));
}
