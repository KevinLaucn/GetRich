import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  isAppPagePath,
  taskDetailPath,
  taskIdFromLocation,
  workspacePaths,
  workspaceRedirectPath,
} from '../../app/contracts/navigation/page-paths.mjs';

test('tasks navigation contract supports root and ?task= deep links', () => {
  assert.equal(workspacePaths.tasks, '/app/tasks');
  assert.equal(isAppPagePath('/app/tasks'), true);
  assert.equal(workspaceRedirectPath('/tasks'), '/app/tasks');
  assert.equal(
    taskDetailPath('11111111-1111-4111-8111-111111111111'),
    '/app/tasks?task=11111111-1111-4111-8111-111111111111',
  );
  assert.equal(
    taskIdFromLocation('/app/tasks', '?task=11111111-1111-4111-8111-111111111111'),
    '11111111-1111-4111-8111-111111111111',
  );
  assert.equal(taskIdFromLocation('/app/mail', '?task=123'), null);
});

test('openapi contract exposes formal tasks endpoints and task_detail notification target', () => {
  const doc = JSON.parse(
    fs.readFileSync(
      path.resolve(process.cwd(), 'app/contracts/openapi.json'),
      'utf8',
    ),
  );
  assert.ok(doc.paths['/api/account/tasks']);
  assert.ok(doc.paths['/api/account/tasks/summary']);
  assert.ok(doc.paths['/api/account/tasks/{taskId}']);
  assert.ok(doc.paths['/api/account/tasks/{taskId}/status']);
  assert.ok(doc.paths['/api/account/tasks/{taskId}/reminder']);
  assert.ok(doc.paths['/api/account/tasks/links/lookup']);
  const targetSchema = JSON.stringify(doc.components?.schemas?.NotificationTarget ?? {});
  assert.ok(targetSchema.includes('task_detail'));
});
