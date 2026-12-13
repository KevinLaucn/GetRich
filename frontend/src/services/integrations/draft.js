import { getIntegrationSetup } from '../../config/integrations/index.js';

export function createIntegrationDraft(app) {
  return {
    name: app.name,
    ...Object.fromEntries((getIntegrationSetup(app.id)?.fields ?? []).map(({ id }) => [id, ''])),
  };
}

// Only local field validation. A provider's authenticated server probe is separate.
export function checkIntegrationDraft(setup, draft, secureContext) {
  const errors = {};
  if (!draft.name.trim()) errors.name = '请输入连接名称。';
  for (const field of setup.fields ?? []) {
    const value = draft[field.id]?.trim();
    if (field.kind === 'select' && !field.options.some((option) => option.value === value)) {
      errors[field.id] = '请选择有效的 API 区域。';
    }
    if (field.kind === 'secret' && secureContext && !value) errors[field.id] = '此项必填。';
  }
  if (Object.keys(errors).length) return { errors, config: 'invalid', provider: 'idle' };
  return {
    errors,
    config:
      (setup.method === 'key' && !secureContext) || setup.method === 'pending'
        ? 'blocked'
        : 'valid',
    provider: 'unavailable',
  };
}
