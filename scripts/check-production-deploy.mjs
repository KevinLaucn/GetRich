import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DIGEST_IMAGE_RE = /^[^\s@]+@sha256:[0-9a-f]{64}$/;
const FORBIDDEN_PROD_ENV = [
  'NYLAS_API_ORIGIN_OVERRIDE',
  'GETRICH_TEST_NYLAS_API_ORIGIN',
  'GETRICH_TEST_GMAIL_API_ORIGIN',
  'GETRICH_ISOLATED_TEST_MODE',
  'ZERNIO_TEST_API_ORIGIN',
  'FACAI_TEST_DB_URL',
  'GETRICH_TEST_DB_URL',
  'FACAI_TEST_REDIS_URL',
  'GETRICH_TEST_REDIS_URL',
  'NYLAS_API_KEY',
  'NYLAS_WEBHOOK_SECRET',
];

export function validateProductionComposeConfig(config) {
  const services = config?.services;
  if (!services || typeof services !== 'object') {
    throw new Error('Missing services in rendered Docker Compose configuration.');
  }
  const names = Object.keys(services).sort();
  if (JSON.stringify(names) !== JSON.stringify(['app', 'migrate', 'postgres', 'redis'])) {
    throw new Error(`Production Compose must define only app, migrate, postgres, and redis (got: ${names.join(', ')}).`);
  }
  const { app, migrate, postgres, redis } = services;
  if (typeof app.image !== 'string' || !DIGEST_IMAGE_RE.test(app.image)) {
    throw new Error(
      `Production app image must be pinned by immutable @sha256 digest (got: ${String(app.image ?? '')}).`,
    );
  }
  if (typeof migrate.image !== 'string' || !DIGEST_IMAGE_RE.test(migrate.image)) {
    throw new Error(
      `Production migrate image must be pinned by immutable @sha256 digest (got: ${String(migrate.image ?? '')}).`,
    );
  }
  if (app.image !== migrate.image) {
    throw new Error('Production app and migrate services must use the exact same pinned image.');
  }
  if (typeof postgres.image !== 'string' || !DIGEST_IMAGE_RE.test(postgres.image)) {
    throw new Error(
      `Production postgres image must be pinned by immutable @sha256 digest (got: ${String(postgres.image ?? '')}).`,
    );
  }
  if (typeof redis.image !== 'string' || !DIGEST_IMAGE_RE.test(redis.image)) {
    throw new Error(
      `Production redis image must be pinned by immutable @sha256 digest (got: ${String(redis.image ?? '')}).`,
    );
  }
  if (app.depends_on?.migrate?.condition !== 'service_completed_successfully') {
    throw new Error('Production app service must wait for migrate service_completed_successfully.');
  }
  if (migrate.depends_on?.postgres?.condition !== 'service_healthy') {
    throw new Error('Production migrate service must wait for postgres service_healthy.');
  }
  if (postgres.ports && postgres.ports.length > 0) {
    throw new Error('Production postgres service must not publish host ports.');
  }
  if (redis.ports && redis.ports.length > 0) {
    throw new Error('Production redis service must not publish host ports.');
  }
  if (config.networks?.database?.internal !== true) {
    throw new Error('Production database network must remain internal.');
  }
  for (const [serviceName, service] of Object.entries(services)) {
    const env = service?.environment ?? {};
    if (serviceName !== 'app' && ['MAIL_R2_ACCESS_KEY_ID','MAIL_R2_SECRET_ACCESS_KEY'].some(key => String(env[key] ?? '').trim())) {
      throw new Error('R2 credentials must only be injected into the app service.');
    }
    if (serviceName === 'app' && ['1','true','yes'].includes(String(env.MAIL_R2_ENABLED ?? '').trim().toLowerCase())) {
      for (const key of ['MAIL_R2_BUCKET','MAIL_R2_ENDPOINT','MAIL_R2_ACCESS_KEY_ID','MAIL_R2_SECRET_ACCESS_KEY']) {
        if (!String(env[key] ?? '').trim()) throw new Error(`Enabled mail R2 requires ${key} in config/app.env.`);
      }
      let endpoint;
      try { endpoint=new URL(String(env.MAIL_R2_ENDPOINT).trim()); } catch { throw new Error('Invalid MAIL_R2_ENDPOINT.'); }
      if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
        throw new Error('MAIL_R2_ENDPOINT must be an HTTPS origin without credentials or path.');
      }
      if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(String(env.MAIL_R2_BUCKET).trim())) {
        throw new Error('Invalid MAIL_R2_BUCKET.');
      }
    }
    for (const key of FORBIDDEN_PROD_ENV) {
      if (Object.hasOwn(env, key) && env[key] !== undefined && env[key] !== null && env[key] !== '') {
        throw new Error(`Forbidden test/override environment variable ${key} found in service ${serviceName}.`);
      }
    }
    for (const providerKey of ['FACAI_MAIL_PROVIDER', 'GETRICH_MAIL_PROVIDER']) {
      const val = String(env[providerKey] ?? '').trim().toLowerCase();
      if (val === 'nylas') {
        throw new Error(
          `Legacy mail provider ${providerKey}=nylas is no longer supported in service ${serviceName}; migrate to Gmail OAuth + Pub/Sub.`,
        );
      }
    }
  }
}

export function runProductionPreflight(deployDir = process.cwd()) {
  const dir = resolve(deployDir);
  if (!existsSync(resolve(dir, 'docker-compose.yml'))) {
    throw new Error(`Missing docker-compose.yml in ${dir}`);
  }
  const rendered = JSON.parse(
    execFileSync('docker', ['compose', '--project-directory', dir, 'config', '--format', 'json'], {
      encoding: 'utf8',
    }),
  );
  validateProductionComposeConfig(rendered);
  return {
    image: rendered.services.app.image,
    postgresImage: rendered.services.postgres.image,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dirArgIndex = process.argv.indexOf('--dir');
  const deployDir =
    dirArgIndex !== -1 && process.argv[dirArgIndex + 1]
      ? process.argv[dirArgIndex + 1]
      : process.env.GETRICH_DEPLOY_DIR || process.cwd();
  try {
    const result = runProductionPreflight(deployDir);
    console.log(`Production Compose preflight passed: app/migrate pinned to ${result.image}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
