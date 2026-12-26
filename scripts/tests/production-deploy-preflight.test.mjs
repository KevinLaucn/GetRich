import assert from 'node:assert/strict';
import test from 'node:test';
import { validateProductionComposeConfig } from '../check-production-deploy.mjs';

const pinnedAppImage = 'ghcr.io/kevinlaucn/getrich@sha256:' + 'a'.repeat(64);
const pinnedPgImage = 'postgres:16-alpine@sha256:' + 'b'.repeat(64);
const pinnedRedisImage = 'redis:7-alpine@sha256:' + 'd'.repeat(64);

function makeBaseConfig() {
  return {
    services: {
      app: {
        image: pinnedAppImage,
        depends_on: { migrate: { condition: 'service_completed_successfully' } },
        environment: { GETRICH_RUNTIME: 'docker', PORT: '4180' },
      },
      migrate: {
        image: pinnedAppImage,
        depends_on: { postgres: { condition: 'service_healthy' } },
        environment: {},
      },
      postgres: {
        image: pinnedPgImage,
        environment: { POSTGRES_DB: 'facai' },
      },
      redis: {
        image: pinnedRedisImage,
      },
    },
    networks: {
      database: { internal: true },
    },
  };
}

test('production preflight accepts pinned digest images shared by app and migrate', () => {
  assert.doesNotThrow(() => validateProductionComposeConfig(makeBaseConfig()));
});

test('production preflight rejects mutable tags and mismatched app/migrate images', () => {
  for (const mutable of ['getrich:local', 'ghcr.io/kevinlaucn/getrich:main', 'ghcr.io/kevinlaucn/getrich:1.2.3']) {
    const config = makeBaseConfig();
    config.services.app.image = mutable;
    config.services.migrate.image = mutable;
    assert.throws(() => validateProductionComposeConfig(config), /@sha256 digest/);
  }
  const mismatched = makeBaseConfig();
  mismatched.services.migrate.image = 'ghcr.io/kevinlaucn/getrich@sha256:' + 'c'.repeat(64);
  assert.throws(() => validateProductionComposeConfig(mismatched), /exact same pinned image/);
});

test('production preflight rejects test or origin override variables in compose environment', () => {
  for (const key of [
    'NYLAS_API_ORIGIN_OVERRIDE',
    'GETRICH_TEST_NYLAS_API_ORIGIN',
    'GETRICH_TEST_GMAIL_API_ORIGIN',
    'GETRICH_ISOLATED_TEST_MODE',
    'FACAI_TEST_DB_URL',
  ]) {
    const config = makeBaseConfig();
    config.services.app.environment[key] = '1';
    assert.throws(() => validateProductionComposeConfig(config), new RegExp(key));
  }
  for (const providerKey of ['FACAI_MAIL_PROVIDER', 'GETRICH_MAIL_PROVIDER']) {
    const config = makeBaseConfig();
    config.services.app.environment[providerKey] = 'nylas';
    assert.throws(() => validateProductionComposeConfig(config), /no longer supported/);
  }
});

test('production preflight rejects incomplete or unsafe enabled R2 config', () => {
  const cfg=makeBaseConfig();
  cfg.services.app.environment.MAIL_R2_ENABLED='true';
  assert.throws(()=>validateProductionComposeConfig(cfg), /MAIL_R2_BUCKET/);
  Object.assign(cfg.services.app.environment,{
    MAIL_R2_BUCKET:'getrich-test',MAIL_R2_ENDPOINT:'http://example.test',
    MAIL_R2_ACCESS_KEY_ID:'fixture-key',MAIL_R2_SECRET_ACCESS_KEY:'fixture-secret'
  });
  assert.throws(()=>validateProductionComposeConfig(cfg),/HTTPS origin/);
  cfg.services.app.environment.MAIL_R2_ENDPOINT='https://example.test';
  assert.doesNotThrow(()=>validateProductionComposeConfig(cfg));
  cfg.services.postgres.environment.MAIL_R2_SECRET_ACCESS_KEY='fixture-secret';
  assert.throws(()=>validateProductionComposeConfig(cfg),/only be injected/);
});
