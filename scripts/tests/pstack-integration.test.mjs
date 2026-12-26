import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  pstackLock,
  validateLock,
  fingerprint,
  assertNoUnmanagedReservedSkills,
} from '../setup-pstack.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');
const lock = JSON.parse(read('skills-lock.json'));
const pinned = pstackLock(lock);

test('pstack frozen lock uses one immutable upstream ref and preserves existing UI skill locks', () => {
  const { names, commit } = validateLock(pinned);
  assert.match(commit, /^[0-9a-f]{40}$/);
  for (const name of ['shadcn', 'migrate-radix-to-base']) {
    assert.equal(lock.skills[name].source, 'shadcn/ui');
    assert(!names.includes(name));
  }
  const bad = structuredClone(pinned);
  bad.skills.architect.ref = 'main';
  assert.throws(() => validateLock(bad), /immutable commit/);
  bad.skills.architect.ref = commit;
  bad.skills.architect.commit = 'a'.repeat(40);
  assert.throws(() => validateLock(bad), /one commit/);
  const unsafe = structuredClone(pinned);
  unsafe.skills['show-me-your-work'] = {
    ...unsafe.skills.architect,
    skillPath: 'skills/show-me-your-work/SKILL.md',
  };
  assert.throws(() => validateLock(unsafe), /high-risk auxiliary/);
  delete bad.skills['poteto-mode'];
  assert.throws(() => validateLock(bad), /full Git commit/);
});

test('only exact pstack skill paths are ignored, no third-party skills tracked or runtime dependency', () => {
  const { names } = validateLock(pinned);
  const ignore = read('.gitignore').split(/\r?\n/);
  assert(!ignore.includes('.agents/') && !ignore.includes('/.agents/'));
  for (const name of names) assert(ignore.includes(`/.agents/skills/${name}/`), name);
  for (const projectSkill of [
    'getrich-bugfix',
    'facai-ui',
    'gmail-api',
    'facai-api-contracts',
    'facai-mail-deploy',
    'getrich-zernio-inbox',
    'shadcn',
    'zernio-api',
    'migrate-radix-to-base',
  ]) {
    assert(!ignore.includes(`/.agents/skills/${projectSkill}/`));
  }
  const tracked = execFileSync('git', ['ls-files', '--', '.agents/skills'], {
    cwd: root,
    encoding: 'utf8',
  }).split('\n');
  for (const name of names)
    assert(!tracked.some((p) => p.startsWith(`.agents/skills/${name}/`)), name);
  for (const path of ['package.json', 'app/frontend/package.json', 'Cargo.toml']) {
    assert(!/pstack|poteto-mode/.test(read(path)), path);
  }
  assert(
    !read('.dockerignore')
      .split(/\r?\n/)
      .some((line) => line.startsWith('!.agents')),
  );
});

test('managed file fingerprint detects edits and refuses symlinks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'getrich-pstack-test-'));
  try {
    const skill = join(dir, 'skill');
    mkdirSync(skill);
    writeFileSync(join(skill, 'SKILL.md'), 'original');
    const original = fingerprint(skill);
    assert.equal(fingerprint(skill), original);
    writeFileSync(join(skill, 'SKILL.md'), 'changed');
    assert.notEqual(fingerprint(skill), original);
    if (process.platform !== 'win32') {
      symlinkSync(join(skill, 'SKILL.md'), join(skill, 'link'));
      assert.throws(() => fingerprint(skill), /non-regular/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy or manually installed excluded skill fails the check without deleting it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'getrich-pstack-reserved-'));
  try {
    const own = join(dir, 'facai-ui');
    mkdirSync(own);
    writeFileSync(join(own, 'SKILL.md'), 'GetRich project fixture');
    const ignores = '/.agents/skills/setup-pstack/\n/.agents/skills/old-pstack-helper/\n';
    assert.doesNotThrow(() => assertNoUnmanagedReservedSkills(dir, ignores, {}, []));
    const reserved = join(dir, 'setup-pstack');
    mkdirSync(reserved);
    writeFileSync(join(reserved, 'SKILL.md'), 'legacy local fixture');
    assert.throws(
      () => assertNoUnmanagedReservedSkills(dir, ignores, {}, []),
      /unmanaged reserved pstack skill: setup-pstack/,
    );
    assert.equal(readFileSync(join(reserved, 'SKILL.md'), 'utf8'), 'legacy local fixture');
    assert.doesNotThrow(() =>
      assertNoUnmanagedReservedSkills(dir, ignores, { 'setup-pstack': 'owned' }, []),
    );
    const other = join(dir, 'old-pstack-helper');
    mkdirSync(other);
    assert.throws(
      () => assertNoUnmanagedReservedSkills(dir, ignores, { 'setup-pstack': 'owned' }, []),
      /unmanaged reserved pstack skill: old-pstack-helper/,
    );
    assert.equal(readFileSync(join(own, 'SKILL.md'), 'utf8'), 'GetRich project fixture');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
