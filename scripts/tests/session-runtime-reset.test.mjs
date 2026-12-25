import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSessionRuntimeReset, resetSessionRuntimes } from '../../app/frontend/src/lib/session-runtime-reset.ts';

test('auth can synchronously clear loaded runtimes without importing feature modules', () => {
  resetSessionRuntimes(); // Nothing loaded yet: no requests or errors.
  const calls = [];
  registerSessionRuntimeReset('integrationStatuses', options => calls.push(['integrations',options.clearPersisted]));
  registerSessionRuntimeReset('mailDirectory', options => calls.push(['mail',options.clearPersisted]));
  resetSessionRuntimes({clearPersisted:false});
  assert.deepEqual(calls,[['mail',false],['integrations',false]]);
  calls.length=0;
  registerSessionRuntimeReset('mailDirectory', options => calls.push(['new mail',options.clearPersisted]));
  resetSessionRuntimes();
  assert.deepEqual(calls,[['new mail',true],['integrations',true]]);
});
