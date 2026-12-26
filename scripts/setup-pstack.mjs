import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = 'skills@1.12.2';
const skillName = /^[a-z][a-z0-9-]*$/;
const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const excluded = new Set(['setup-pstack', 'no-comments', 'no-prose', 'show-me-your-work']);

export function pstackLock(lock) {
  assert.equal(lock.version, 2);
  return {
    skills: Object.fromEntries(
      Object.entries(lock.skills).filter(([, entry]) => entry.source === 'backnotprop/pstack'),
    ),
    version: 2,
  };
}

export function validateLock(lock) {
  assert.equal(lock.version, 2);
  const names = Object.keys(lock.skills).sort();
  assert(
    !names.some((name) => excluded.has(name)),
    'high-risk auxiliary skills must not be installed for default discovery',
  );
  assert(names.length > 0);
  const commit = lock.skills['poteto-mode']?.commit;
  assert(sha.test(commit), 'pstack must be pinned to a full Git commit');
  for (const name of names) {
    assert(skillName.test(name), 'invalid skill name');
    const entry = lock.skills[name];
    assert.equal(entry.source, 'backnotprop/pstack');
    assert.equal(entry.sourceType, 'github');
    assert.equal(entry.commit, commit, 'all pstack skills must use one commit');
    assert.equal(entry.ref, commit, 'ref must be the immutable commit');
    assert.equal(entry.skillPath, `skills/${name}/SKILL.md`);
    assert(digest.test(entry.computedHash), 'missing skill integrity hash');
  }
  for (const required of [
    'poteto-mode',
    'architect',
    'arena',
    'swarm',
    'interrogate',
    'figure-it-out',
    'why',
    'how',
    'tdd',
    'blast-radius',
    'benchmark-checklist',
    'unslop',
    'technical-writing',
    'principle-prove-it-works',
    'principle-fix-root-causes',
  ]) {
    assert(names.includes(required), `missing pstack dependency: ${required}`);
  }
  return { names, commit };
}

// Local fingerprints detect edits before replacing previously managed directories.
export function fingerprint(dir) {
  const hash = createHash('sha256');
  function walk(path, prefix = '') {
    assert(lstatSync(path).isDirectory(), `not a regular directory: ${path}`);
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const relative = prefix + entry.name;
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        hash.update(`D\0${relative}\0`);
        walk(child, relative + '/');
      } else {
        assert(entry.isFile(), `refusing non-regular file: ${relative}`);
        const bytes = readFileSync(child);
        hash.update(`F\0${relative}\0${bytes.length}\0`);
        hash.update(bytes);
      }
    }
  }
  walk(dir);
  return hash.digest('hex');
}

function git(args, cwd = root) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function assertManagedPath(name) {
  assert(skillName.test(name), 'invalid managed skill');
  const relative = `.agents/skills/${name}/`;
  assert(!git(['ls-files', '--', relative]), `will not replace tracked GetRich skill: ${name}`);
  assert(
    readFileSync(join(root, '.gitignore'), 'utf8')
      .split(/\r?\n/)
      .includes('/' + relative),
    `missing exact ignore rule: ${name}`,
  );
  assert(
    git(['check-ignore', '--', relative + 'SKILL.md']),
    `managed path is not ignored: ${name}`,
  );
}

function present(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function assertNoUnmanagedReservedSkills(skillsDir, ignoreText, oldFiles, names) {
  const reserved = ignoreText
    .split(/\r?\n/)
    .map((line) => /^\/\.agents\/skills\/([a-z][a-z0-9-]*)\/$/.exec(line)?.[1])
    .filter(Boolean);
  for (const name of new Set([...reserved, ...excluded])) {
    if (present(join(skillsDir, name)) && !Object.hasOwn(oldFiles, name) && !names.includes(name)) {
      throw new Error(`unmanaged reserved pstack skill: ${name}; preserve and review it first`);
    }
  }
}

function install(checkOnly = false) {
  // Leave existing shadcn/UI and any other vendor lock entries untouched.
  const lock = pstackLock(JSON.parse(readFileSync(join(root, 'skills-lock.json'), 'utf8')));
  const raw = JSON.stringify(lock, null, 2) + '\n';
  const { names, commit } = validateLock(lock);
  const lockHash = createHash('sha256').update(raw).digest('hex');
  const agents = join(root, '.agents');
  const skills = join(agents, 'skills');
  const marker = join(agents, 'pstack-installed.json');
  const mutex = join(agents, '.pstack-install.lock');
  assert(lstatSync(agents).isDirectory(), 'refusing a linked .agents root');
  if (checkOnly) assert(!present(mutex), 'pstack installation in progress');
  else mkdirSync(mutex); // Fail closed if another installer is working.
  let stage;
  let keepLock = false;
  let oldMoved = [];
  let newMoved = [];
  try {
    assert(lstatSync(skills).isDirectory(), 'refusing a linked skills root');
    if (present(marker)) assert(lstatSync(marker).isFile(), 'refusing linked installation record');
    const old = present(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : { files: {} };
    assert(old.files && typeof old.files === 'object' && !Array.isArray(old.files));
    const oldNames = Object.keys(old.files);
    const ignoredPaths = readFileSync(join(root, '.gitignore'), 'utf8');
    assertNoUnmanagedReservedSkills(skills, ignoredPaths, old.files, names);
    const union = [...new Set([...names, ...oldNames])];
    for (const name of union) {
      assertManagedPath(name);
      const path = join(skills, name);
      if (present(path)) {
        assert(
          old.files[name] && fingerprint(path) === old.files[name],
          `unmanaged or modified skill: ${name}; preserve and review it first`,
        );
      }
    }
    if (
      old.lockHash === lockHash &&
      names.every((name) => present(join(skills, name))) &&
      oldNames.length === names.length &&
      names.every((name) => oldNames.includes(name)) &&
      old.commit === commit
    ) {
      console.log(
        `pstack already installed: ${commit} (${names.length} skills, shared Codex/Antigravity)`,
      );
      return;
    }

    assert(
      !checkOnly,
      'pstack not installed at the locked revision; run node scripts/setup-pstack.mjs when authorized',
    );

    // Let the official installer restore the frozen lock in an isolated project.
    stage = mkdtempSync(join(agents, '.pstack-stage-'));
    git(['init', '-q'], stage);
    writeFileSync(join(stage, 'skills-lock.json'), raw);
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    execFileSync(
      npx,
      ['--yes', cli, 'install', '--frozen-lockfile', '--agent', 'codex', 'antigravity'],
      {
        cwd: stage,
        stdio: 'inherit',
        shell: process.platform === 'win32',
        env: { ...process.env, SKILLS_TELEMETRY_DISABLED: '1' },
      },
    );
    assert.equal(
      readFileSync(join(stage, 'skills-lock.json'), 'utf8'),
      raw,
      'installer changed frozen lock',
    );
    const incoming = join(stage, '.agents', 'skills');
    assert.deepEqual(readdirSync(incoming).sort(), names, 'unexpected installed skills');
    for (const name of names) {
      const dir = join(incoming, name);
      assert.match(
        readFileSync(join(dir, 'SKILL.md'), 'utf8'),
        /^disable-model-invocation: true$/m,
        `skill unexpectedly enables implicit invocation: ${name}`,
      );
      assert.match(
        readFileSync(join(dir, 'agents', 'openai.yaml'), 'utf8'),
        /^\s+allow_implicit_invocation: false$/m,
        `skill unexpectedly enables Codex implicit invocation: ${name}`,
      );
    }
    const files = Object.fromEntries(
      names.map((name) => [name, fingerprint(join(incoming, name))]),
    );
    const backup = join(stage, 'previous');
    mkdirSync(backup);
    const nextMarker = join(stage, 'pstack-installed.json');
    writeFileSync(nextMarker, JSON.stringify({ lockHash, commit, files }, null, 2) + '\n');

    // Both tools share this one physical installation. Any unsuccessful replacement
    // restores the previous managed files; project skills are never touched.
    for (const name of union) assertManagedPath(name);
    assertNoUnmanagedReservedSkills(
      skills,
      readFileSync(join(root, '.gitignore'), 'utf8'),
      old.files,
      names,
    );
    for (const name of oldNames) {
      const path = join(skills, name);
      if (present(path)) {
        assert.equal(fingerprint(path), old.files[name], `skill changed during install: ${name}`);
        renameSync(path, join(backup, name));
        oldMoved.push(name);
      }
    }
    for (const name of names) {
      assert(!present(join(skills, name)), `skill appeared during install: ${name}`);
      renameSync(join(incoming, name), join(skills, name));
      newMoved.push(name);
    }
    renameSync(nextMarker, marker);
    oldMoved = [];
    newMoved = [];
    console.log(`pstack installed: ${commit} (${names.length} skills, shared Codex/Antigravity)`);
  } catch (error) {
    // Keep a backup if rollback itself fails; never discard a user's file.
    try {
      for (const name of newMoved.reverse())
        renameSync(join(skills, name), join(stage, '.agents', 'skills', name));
      for (const name of oldMoved.reverse())
        renameSync(join(stage, 'previous', name), join(skills, name));
      oldMoved = [];
      newMoved = [];
    } catch (rollbackError) {
      console.error('Rollback needs inspection; backup retained:', stage, rollbackError.message);
      stage = undefined;
      keepLock = true;
    }
    throw error;
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true });
    if (!checkOnly && !keepLock) rmSync(mutex, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  install(process.argv.includes('--check'));
}
