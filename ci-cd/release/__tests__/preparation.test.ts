import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import * as release from '../../release.ts';
import { createHotfixReleasePlan } from '../hotfixPlan.ts';
import { createReleaseCandidate } from '../preparation.ts';

const backend = '@sample/backend';
const frontend = '@sample/frontend';
const shared = '@sample/shared';
const backendManifest = 'apps/queue-runner/package.json';
const frontendManifest = 'apps/front-office/package.json';
const backendChangelog = 'apps/queue-runner/CHANGELOG.md';
const frontendChangelog = 'apps/front-office/CHANGELOG.md';
const unaffectedManifest = 'apps/scheduler/package.json';
const sharedManifest = 'packages/shared/package.json';
const oldChangelog = `# Queue runner

Job status and retry history.

## 1.2.3

### Patch Changes

- fix: record jobs that are waiting
`;
const oldReleaseEntry = oldChangelog.slice(oldChangelog.indexOf('## 1.2.3'));
const configFile = '.changeset/config.json';
const mainRef = 'refs/heads/main';
const changesetsPackage = 'node_modules/@changesets/cli';
const installedChangesets = fileURLToPath(new URL(`../../../${changesetsPackage}`, import.meta.url));
const installedFormatter = fileURLToPath(new URL('../../../node_modules/vite-plus', import.meta.url));
let fixture: string;
let cwd: string;
let temporaryRoot: string;
let installerLog: string;

const git = (directory: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Release Fixture',
      '-c',
      'user.email=fixture@example.test',
      '-c',
      'commit.gpgsign=false',
      ...args
    ],
    { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();

const write = (relativePath: string, content: string, mode?: number) => {
  const file = join(cwd, relativePath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, { mode });
};

const manifest = (relativePath: string, name: string, version: string, dependencies = {}) =>
  write(relativePath, JSON.stringify({ name, version, private: true, dependencies }));

const commit = (message: string) => {
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', message);
  return git(cwd, 'rev-parse', 'HEAD');
};

const fixturePlan = async ({
  fixed = [],
  existingInput,
  versionFixture = false,
  existingChangelog = oldChangelog
}: {
  fixed?: string[][];
  existingInput?: { path: string; content: string };
  versionFixture?: boolean;
  existingChangelog?: string;
} = {}) => {
  write('package.json', JSON.stringify({ name: 'sample-workspace', private: true }));
  write('pnpm-workspace.yaml', 'packages: [apps/*, packages/*]\n');
  write('.gitignore', 'node_modules/\n');
  write(
    configFile,
    JSON.stringify({
      baseBranch: 'main',
      changelog: '@changesets/cli/changelog',
      privatePackages: { version: true, tag: false },
      fixed
    })
  );
  write('.changeset/README.md', 'Release notes live in this directory.\n');
  if (existingInput) write(existingInput.path, existingInput.content);
  manifest(backendManifest, backend, '1.2.3', { [shared]: 'workspace:*' });
  manifest(frontendManifest, frontend, '2.1.4', { [shared]: 'workspace:*' });
  manifest(sharedManifest, shared, '0.3.0');
  if (versionFixture) {
    manifest(unaffectedManifest, '@sample/scheduler', '4.2.0');
    write(backendChangelog, existingChangelog);
    write('pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    symlinkSync(installedFormatter, join(cwd, 'node_modules/vite-plus'), 'dir');
  }
  const onboardingSha = commit('build: establish a workspace');

  write('packages/shared/src/index.ts', 'correct job status');
  commit('fix: correct job status');
  write('apps/queue-runner/src/worker.ts', 'retry empty jobs');
  const sourceSha = commit(versionFixture ? 'feat: retry `idle` jobs' : 'feat: retry empty jobs');
  git(cwd, 'tag', 'onboarding', onboardingSha);
  return release.createReleasePlan({ cwd, sourceSha, onboardingSha });
};

const snapshot = () => ({
  refs: git(cwd, 'show-ref'),
  head: readFileSync(join(cwd, '.git/HEAD')),
  index: readFileSync(join(cwd, '.git/index')),
  config: readFileSync(join(cwd, '.git/config')),
  status: git(cwd, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'),
  manifest: readFileSync(join(cwd, backendManifest)),
  configFile: readFileSync(join(cwd, configFile)),
  inputs: readdirSync(join(cwd, '.changeset')).sort()
});

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'release-preparation-fixture-'));
  temporaryRoot = join(fixture, 'temporary-output');
  mkdirSync(temporaryRoot);
  vi.stubEnv('TMPDIR', temporaryRoot);
  cwd = join(fixture, 'caller');
  mkdirSync(cwd);
  git(cwd, 'init', '-qb', 'main');
  const changesets = join(cwd, changesetsPackage);
  mkdirSync(dirname(changesets), { recursive: true });
  symlinkSync(installedChangesets, changesets, 'dir');
  installerLog = join(fixture, 'package-manager.log');
  vi.stubEnv('RELEASE_FIXTURE_INSTALL_LOG', installerLog);
  const bin = join(fixture, 'bin');
  for (const executable of ['pnpm', 'npm', 'npx', 'corepack']) {
    write(
      `../bin/${executable}`,
      '#!/bin/sh\nprintf "%s\\n" "$0 $*" >> "$RELEASE_FIXTURE_INSTALL_LOG"\nexit 1\n',
      0o755
    );
  }
  vi.stubEnv('PATH', [bin, process.env.PATH].join(delimiter));
});

afterEach(() => {
  const invokedInstaller = existsSync(installerLog) ? readFileSync(installerLog, 'utf8') : '';
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
  expect(invokedInstaller).toBe('');
});

const hotfixBranch = 'refs/heads/customer-recovery';
const stableBaseTag = `${backend}-v1.2.4`;
const activeHotfixBranches = [{ packageName: backend, targetVersion: '1.2.5', branchRef: hotfixBranch }];
const imageAnnotation = `Image: registry.example/team/backend@sha256:${'a'.repeat(64)}`;

const startHotfix = async () => {
  await fixturePlan({ versionFixture: true });
  manifest(backendManifest, backend, '1.2.4', { [shared]: 'workspace:*' });
  const baseSha = commit(`chore: release 1 app\n\n${backend}:v1.2.4`);
  git(cwd, 'tag', '-a', stableBaseTag, '-m', imageAnnotation, baseSha);
  git(cwd, 'switch', '-qc', 'customer-recovery');
  git(cwd, 'branch', '-D', 'main');
  write('node_modules/install-marker', 'installed once');
  return baseSha;
};

const commitHotfix = () => {
  write('apps/queue-runner/src/worker.ts', 'recover queued jobs');
  return commit('fix: recover queued jobs');
};

const hotfixOptions = (sourceSha: string) => {
  const selection = { baseTag: stableBaseTag, branchRef: hotfixBranch, sourceSha };
  const hotfix = { selection, activeBranches: activeHotfixBranches };
  return { cwd, plan: createHotfixReleasePlan({ cwd, ...hotfix }), hotfix };
};

test('prepares hotfix .1 and .2 with installed Changesets in the same checkout', async () => {
  await startHotfix();
  const configPath = join(cwd, configFile);
  const config = readFileSync(configPath);
  chmodSync(configPath, 0o664);
  const baseTagSha = git(cwd, 'rev-parse', stableBaseTag);
  for (const counter of [1, 2]) {
    if (counter === 2) git(cwd, 'switch', '-q', 'customer-recovery');
    write('apps/queue-runner/src/worker.ts', `recover queued jobs ${counter}`);
    const subject = `fix: recover queued jobs ${counter}`;
    const sourceSha = commit(subject);
    if (counter === 2) git(cwd, 'switch', '-q', '--detach', sourceSha);
    const options = hotfixOptions(sourceSha);
    const version = `1.2.5-hotfix.${counter}`;
    const tag = `${backend}-${version}`;
    const candidate = await createReleaseCandidate(options);
    if (!candidate || !('candidateSha' in candidate)) throw new Error('Expected a hotfix candidate.');
    expect(candidate).toMatchObject({
      preparationDir: realpathSync(cwd),
      hotfix: { ...options.plan, candidateSha: candidate.candidateSha },
      releaseCommitSubject: 'chore: release 1 app',
      releaseCommitMessage: `chore: release 1 app\n\n${backend}:v${version}`,
      gitTags: [tag],
      apps: [{ packageName: backend, directory: 'apps/queue-runner', version }]
    });
    expect(git(cwd, 'rev-list', '--parents', '-n', '1', 'HEAD')).toBe(`${candidate.candidateSha} ${sourceSha}`);
    expect(git(cwd, 'rev-parse', '--symbolic-full-name', 'HEAD')).toBe('HEAD');
    expect(git(cwd, 'rev-parse', hotfixBranch)).toBe(sourceSha);
    expect(git(cwd, 'diff', '--name-only', sourceSha, 'HEAD')).toBe(`${backendChangelog}\n${backendManifest}`);
    expect(git(cwd, 'show', `HEAD:${backendChangelog}`)).toContain(
      `## ${version}\n\n### Patch Changes\n\n- ${subject}`
    );
    expect(git(cwd, 'show', `HEAD:${backendChangelog}`)).toContain(oldReleaseEntry.trimEnd());
    expect(JSON.parse(git(cwd, 'show', `HEAD:${backendManifest}`)).version).toBe(version);
    expect(git(cwd, 'rev-parse', stableBaseTag)).toBe(baseTagSha);
    expect(readFileSync(configPath)).toEqual(config);
    expect(statSync(configPath).mode & 0o777).toBe(0o664);
    expect(readFileSync(join(cwd, 'node_modules/install-marker'), 'utf8')).toBe('installed once');
    expect(git(cwd, 'status', '--porcelain=v1')).toBe('');
    expect(readdirSync(temporaryRoot)).toEqual([]);

    if (counter === 1) {
      git(cwd, 'switch', '-q', '--detach', sourceSha);
      await expect(createReleaseCandidate(options)).resolves.toEqual(candidate);
    }
    git(cwd, 'update-ref', hotfixBranch, candidate.candidateSha, sourceSha);
    git(cwd, 'tag', '-a', tag, '-m', imageAnnotation, candidate.candidateSha);
  }
});

test.each([
  ['baseTag', `${backend}-1.2.4`],
  ['baseTagSha', '1'.repeat(40)],
  ['baseSha', '2'.repeat(40)],
  ['branchRef', 'refs/heads/other-customer'],
  ['sourceSha', '3'.repeat(40)],
  ['packageName', frontend],
  ['version', '1.2.5-hotfix.2'],
  ['candidateSha', '4'.repeat(40)]
])('rejects a changed hotfix plan field %s before generating input', async (field, value) => {
  await startHotfix();
  const options = hotfixOptions(commitHotfix());
  const before = snapshot();
  await expect(createReleaseCandidate({ ...options, plan: { ...options.plan, [field]: value } })).rejects.toThrow(
    'The hotfix plan must match'
  );
  expect(snapshot()).toEqual(before);
});

test('rejects a hotfix plan when the selected branch advanced', async () => {
  await startHotfix();
  const options = hotfixOptions(commitHotfix());
  write('apps/queue-runner/src/worker.ts', 'recover other jobs');
  commit('fix: recover other jobs');
  const before = snapshot();
  await expect(createReleaseCandidate(options)).rejects.toThrow('must match the tip');
  expect(snapshot()).toEqual(before);
});

test('rejects a checkout attached through a symbolic alias of the selected branch', async () => {
  await startHotfix();
  const options = hotfixOptions(commitHotfix());
  git(cwd, 'symbolic-ref', 'refs/heads/branch-alias', hotfixBranch);
  git(cwd, 'symbolic-ref', 'HEAD', 'refs/heads/branch-alias');
  const before = snapshot();
  await expect(createReleaseCandidate(options)).rejects.toThrow('Checkout is at refs/heads/branch-alias.');
  expect(snapshot()).toEqual(before);
});

test('checks the pinned hotfix base again before writing generated inputs', async () => {
  const baseSha = await startHotfix();
  const options = hotfixOptions(commitHotfix());
  const before = snapshot();

  await expect(
    createReleaseCandidate(options, (state, stage) => {
      if (state === 'Starting' && stage === 'Changesets status') {
        git(cwd, 'tag', '-fa', stableBaseTag, '-m', `Verified release\n\n${imageAnnotation}`, baseSha);
      }
    })
  ).rejects.toThrow('no longer matches its verified object');

  expect(snapshot()).toEqual({ ...before, refs: git(cwd, 'show-ref') });
  expect(readdirSync(temporaryRoot)).toEqual([]);
});

test('returns verified no-release without changing the checkout or requiring the installed tools', async () => {
  const sourceSha = await startHotfix();
  const options = hotfixOptions(sourceSha);
  unlinkSync(join(cwd, changesetsPackage));
  const before = snapshot();

  await expect(createReleaseCandidate(options)).resolves.toEqual({
    status: 'no-release',
    sourceSha,
    hotfix: options.plan,
    apps: [],
    gitTags: [],
    releaseCommitSubject: null,
    releaseCommitMessage: null
  });
  expect(snapshot()).toEqual(before);
});

test('restores the config and removes generated inputs when Changesets hotfix versioning fails', async () => {
  await startHotfix();
  const config = JSON.parse(readFileSync(join(cwd, configFile), 'utf8'));
  write(configFile, JSON.stringify({ ...config, changelog: './missing-changelog.cjs' }));
  commit('build: configure a missing changelog module');
  const options = hotfixOptions(commitHotfix());
  const before = snapshot();

  await expect(createReleaseCandidate(options)).rejects.toThrow('failed during Changesets version');

  expect(snapshot()).toEqual(before);
  expect(readdirSync(temporaryRoot)).toEqual([]);
  expect(readFileSync(join(cwd, 'node_modules/install-marker'), 'utf8')).toBe('installed once');
});

test('preserves a config concurrently replaced during hotfix versioning', async () => {
  await startHotfix();
  const config = JSON.parse(readFileSync(join(cwd, configFile), 'utf8'));
  const changedConfig = JSON.stringify({ ...config, baseBranch: 'different' });
  write(configFile, JSON.stringify({ ...config, changelog: './changing-changelog.cjs' }));
  write(
    '.changeset/changing-changelog.cjs',
    `const { writeFileSync } = require('node:fs');
    const { join } = require('node:path');
    module.exports = {
      getReleaseLine: async () => {
        writeFileSync(join(__dirname, 'config.json'), ${JSON.stringify(changedConfig)});
        throw new Error('Fixture changelog stopped');
      },
      getDependencyReleaseLine: async () => ''
    };
    `
  );
  commit('build: simulate a simultaneous config change');
  const options = hotfixOptions(commitHotfix());
  const before = snapshot();

  await expect(createReleaseCandidate(options)).rejects.toThrow('config.json changed during release preparation');

  expect(snapshot()).toEqual({
    ...before,
    status: 'M .changeset/config.json',
    configFile: Buffer.from(changedConfig)
  });
  expect(readdirSync(temporaryRoot)).toEqual([]);
});

test('checks the installed Changesets CLI in the existing main checkout with installers blocked', async () => {
  const plan = await fixturePlan();
  write('node_modules/install-marker', 'installed once');
  const earlier = new Date('2022-03-01T00:00:00Z');
  utimesSync(join(cwd, backendManifest), earlier, earlier);
  const before = snapshot();
  const report = vi.fn();
  vi.stubEnv('NODE_COMPILE_CACHE', join(cwd, 'node-compile-cache'));
  const prepared = await release.prepareReleaseCheckout({ cwd, plan }, report);

  expect(prepared).toEqual({ preparationDir: realpathSync(cwd), sourceSha: plan.sourceSha });
  const { preparationDir } = prepared!;
  expect(git(preparationDir, 'rev-parse', 'HEAD')).toBe(plan.sourceSha);
  expect(readFileSync(join(preparationDir, 'node_modules/install-marker'), 'utf8')).toBe('installed once');
  expect(JSON.parse(readFileSync(join(preparationDir, backendManifest), 'utf8')).version).toBe('1.2.3');
  expect(JSON.parse(readFileSync(join(preparationDir, frontendManifest), 'utf8')).version).toBe('2.1.4');
  expect(git(preparationDir, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all')).toBe(
    '?? .changeset/release-%40sample%2Fbackend.md\n?? .changeset/release-%40sample%2Ffrontend.md'
  );
  expect(report.mock.calls).toEqual([
    ['Starting', 'release checkout'],
    ['Completed', 'release checkout'],
    ['Starting', 'Changesets status'],
    ['Completed', 'Changesets status', [backend, frontend]]
  ]);
  expect(readdirSync(temporaryRoot)).toEqual([]);
  expect(snapshot()).toEqual({
    ...before,
    status: '?? .changeset/release-%40sample%2Fbackend.md\n?? .changeset/release-%40sample%2Ffrontend.md',
    inputs: [...before.inputs, 'release-%40sample%2Fbackend.md', 'release-%40sample%2Ffrontend.md']
  });
});

test('reports a missing Changesets install in the checked workspace without falling back', async () => {
  const plan = await fixturePlan();
  unlinkSync(join(cwd, changesetsPackage));
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan })).rejects.toThrow(
    'The Changesets CLI is unavailable in the release workspace.'
  );
  expect(snapshot()).toEqual(before);
  expect(readdirSync(temporaryRoot)).toEqual([]);
});

test.each(['feature/palette', 'fix/palette'])('rejects attached %s even at the planned SHA', async (branch) => {
  const plan = await fixturePlan();
  git(cwd, 'switch', '-qc', branch);
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan, sourceRef: mainRef })).rejects.toThrow(
    'Release preparation requires main.'
  );
  expect(snapshot()).toEqual(before);
});

test.each(['refs/pull/42/merge', 'refs/heads/feature/palette', 'refs/heads/fix/palette'])(
  'rejects CI source %s even with an attached main checkout',
  async (sourceRef) => {
    const plan = await fixturePlan();
    const before = snapshot();

    await expect(release.prepareReleaseCheckout({ cwd, plan, sourceRef })).rejects.toThrow(
      `Received source ref "${sourceRef}"`
    );
    expect(snapshot()).toEqual(before);
  }
);

test('checks a detached main checkout using the supplied CI source ref and local main', async () => {
  const plan = await fixturePlan();
  git(cwd, 'switch', '-q', '--detach');
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan, sourceRef: mainRef })).resolves.toEqual({
    preparationDir: realpathSync(cwd),
    sourceSha: plan.sourceSha
  });
  const after = snapshot();
  expect(after.refs).toBe(before.refs);
  expect(after.head).toEqual(before.head);
  expect(after.index).toEqual(before.index);
  expect(after.status).toContain('?? .changeset/release-%40sample%2Fbackend.md');
});

test('rejects a detached HEAD without the CI source ref', async () => {
  const plan = await fixturePlan();
  git(cwd, 'switch', '-q', '--detach');
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan })).rejects.toThrow(
    'A detached main checkout needs sourceRef "refs/heads/main".'
  );
  expect(snapshot()).toEqual(before);
});

test.each(['missing', 'stale'])('rejects a detached main checkout when local main is %s', async (mode) => {
  const plan = await fixturePlan();
  git(cwd, 'switch', '-q', '--detach');
  if (mode === 'missing') git(cwd, 'branch', '-D', 'main');
  else git(cwd, 'branch', '-f', 'main', 'onboarding');
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan, sourceRef: mainRef })).rejects.toThrow(
    'The initial checkout must provide a local main branch at the planned SHA for Changesets status.'
  );
  expect(snapshot()).toEqual(before);
});

test('rejects an ambiguous main ref', async () => {
  const plan = await fixturePlan();
  git(cwd, 'tag', 'main', 'onboarding');
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan })).rejects.toThrow(
    'Changesets status requires an unambiguous local main branch.'
  );
  expect(snapshot()).toEqual(before);
});

test('rejects a clean main checkout when HEAD has moved since planning', async () => {
  const plan = await fixturePlan();
  write('README.md', 'Updated guide\n');
  const head = commit('docs: update the guide');
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan })).rejects.toThrow(
    `Checkout HEAD ${head} does not match planned source ${plan.sourceSha}.`
  );
  expect(snapshot()).toEqual(before);
});

test.each(['staged', 'unstaged', 'untracked'])('rejects a main checkout with %s changes', async (dirty) => {
  const plan = await fixturePlan();
  const untracked = '.changeset/local.md';
  if (dirty === 'untracked') write(untracked, 'Local release notes\n');
  else manifest(backendManifest, backend, '9.0.0');
  if (dirty === 'staged') git(cwd, 'add', backendManifest);
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan })).rejects.toThrow(
    'Release preparation requires a clean checkout.'
  );
  expect(snapshot()).toEqual(before);
  if (dirty === 'untracked') expect(readFileSync(join(cwd, untracked), 'utf8')).toBe('Local release notes\n');
});

test('rejects an extra workspace release from Changesets and removes only generated inputs', async () => {
  const plan = await fixturePlan({ fixed: [[backend, shared]] });
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan })).rejects.toThrow(
    /Changesets status differs from the release plan[\s\S]*@sample\/shared/
  );

  expect(readdirSync(temporaryRoot)).toEqual([]);
  expect(snapshot()).toEqual(before);
});

test.each(['currentVersion', 'proposedVersion'] as const)('rejects an incorrect planned %s', async (field) => {
  const plan = await fixturePlan();
  const mismatchedPlan = {
    ...plan,
    apps: plan.apps.map((app) =>
      app.packageName === backend && app.bump !== null ? { ...app, [field]: '9.0.0' } : app
    )
  };
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan: mismatchedPlan })).rejects.toThrow(
    /Changesets status differs from the release plan[\s\S]*Expected: @sample\/backend minor[^\n]*9\.0\.0[\s\S]*Actual: @sample\/backend minor 1\.2\.3 → 1\.3\.0/
  );
  expect(readdirSync(temporaryRoot)).toEqual([]);
  expect(snapshot()).toEqual(before);
});

test('rejects a preexisting patch even when it leaves the planned releases unchanged', async () => {
  const path = '.changeset/manual-fix.md';
  const content = `---\n"${backend}": patch\n---\n\nUpdate worker notes.\n`;
  const plan = await fixturePlan({
    existingInput: { path, content }
  });
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan })).rejects.toThrow(
    /Changesets status contains unexpected input[\s\S]*Actual changesets: manual-fix, /
  );
  expect(readdirSync(temporaryRoot)).toEqual([]);
  expect(snapshot()).toEqual(before);
  expect(readFileSync(join(cwd, path), 'utf8')).toBe(content);
});

test('rejects preexisting release input at a generated path', async () => {
  const path = '.changeset/release-%40sample%2Fbackend.md';
  const plan = await fixturePlan({
    existingInput: {
      path,
      content: `---\n"${backend}": minor\n---\n\nfix: correct job status\n\nfeat: retry empty jobs\n`
    }
  });

  await expect(release.prepareReleaseCheckout({ cwd, plan })).rejects.toThrow(
    `The source checkout already contains ${path}.`
  );
  expect(readdirSync(temporaryRoot)).toEqual([]);
});

test.each([
  { mode: 'pre', tag: 'next' },
  { mode: 'exit', tag: 'next', initialVersions: { [backend]: '1.2.3', [frontend]: '2.1.4' }, changesets: [] }
])('rejects prerelease state in $mode mode before invoking Changesets', async (state) => {
  const path = '.changeset/pre.json';
  const plan = await fixturePlan({ existingInput: { path, content: JSON.stringify(state) } });

  await expect(release.prepareReleaseCheckout({ cwd, plan })).rejects.toThrow(
    `The source checkout contains prerelease state at ${path}.`
  );
  expect(readdirSync(temporaryRoot)).toEqual([]);
});

test('skips preparation when there is no release', async () => {
  const plan = await fixturePlan();
  const onboardingSha = plan.apps[0].baselineSha;
  const emptyPlan = await release.createReleasePlan({ cwd, sourceSha: onboardingSha, onboardingSha });
  const report = vi.fn();

  await expect(release.prepareReleaseCheckout({ cwd, plan: emptyPlan }, report)).resolves.toBeNull();
  await expect(release.versionReleaseCheckout({ cwd, plan: emptyPlan }, report)).resolves.toBeNull();
  expect(readdirSync(temporaryRoot)).toEqual([]);
  expect(report).not.toHaveBeenCalled();
});

test('removes generated changesets when the installed CLI fails', async () => {
  const plan = await fixturePlan();
  write(configFile, '{ invalid config }');
  const sourceSha = commit('build: change the release configuration');
  const before = snapshot();

  await expect(release.prepareReleaseCheckout({ cwd, plan: { ...plan, sourceSha } })).rejects.toThrow(
    /failed during Changesets status[\s\S]*Command failed:/
  );
  expect(readdirSync(temporaryRoot)).toEqual([]);
  expect(snapshot()).toEqual(before);
});

test.each([
  { detached: false, existingChangelog: oldChangelog },
  { detached: true, existingChangelog: oldReleaseEntry }
])(
  'versions only the planned apps and verifies release evidence (detached: $detached)',
  async ({ detached, existingChangelog }) => {
    const plan = await fixturePlan({ versionFixture: true, existingChangelog });
    if (detached) git(cwd, 'switch', '-q', '--detach');
    const before = snapshot();
    const lockfile = readFileSync(join(cwd, 'pnpm-lock.yaml'));
    const unaffected = [unaffectedManifest, sharedManifest].map((path) => readFileSync(join(cwd, path)));
    write('node_modules/install-marker', 'installed once');
    const report = vi.fn();

    const result = await release.versionReleaseCheckout({ cwd: join(cwd, 'apps'), plan, sourceRef: mainRef }, report);

    expect(result).toEqual({ preparationDir: realpathSync(cwd), sourceSha: plan.sourceSha });
    const preamble = existingChangelog.slice(0, existingChangelog.indexOf(oldReleaseEntry));
    expect(readFileSync(join(cwd, backendChangelog), 'utf8')).toBe(`${preamble}## 1.3.0

### Minor Changes

- fix: correct job status

  feat: retry \`idle\` jobs

${oldReleaseEntry}`);
    expect(readFileSync(join(cwd, frontendChangelog), 'utf8')).toBe(`# ${frontend}

## 2.1.5

### Patch Changes

- fix: correct job status
`);
    expect(JSON.parse(readFileSync(join(cwd, backendManifest), 'utf8')).version).toBe('1.3.0');
    expect(JSON.parse(readFileSync(join(cwd, frontendManifest), 'utf8')).version).toBe('2.1.5');
    expect(readFileSync(join(cwd, 'pnpm-lock.yaml'))).toEqual(lockfile);
    expect([unaffectedManifest, sharedManifest].map((path) => readFileSync(join(cwd, path)))).toEqual(unaffected);
    expect(readFileSync(join(cwd, 'node_modules/install-marker'), 'utf8')).toBe('installed once');
    expect(readdirSync(temporaryRoot)).toEqual([]);
    expect(snapshot()).toEqual({
      ...before,
      manifest: readFileSync(join(cwd, backendManifest)),
      status: `M ${frontendManifest}\n M ${backendChangelog}\n M ${backendManifest}\n?? ${frontendChangelog}`
    });
    expect(report.mock.calls).toEqual([
      ['Starting', 'release checkout'],
      ['Completed', 'release checkout'],
      ['Starting', 'Changesets status'],
      ['Completed', 'Changesets status', [backend, frontend]],
      ['Starting', 'Changesets version', [backend, frontend]],
      ['Completed', 'Changesets version', [backend, frontend]],
      ['Starting', 'changelog formatting', [backend, frontend]],
      ['Completed', 'changelog formatting', [backend, frontend]],
      ['Starting', 'candidate verification', [backend, frontend]],
      ['Completed', 'candidate verification', [backend, frontend]]
    ]);

    const candidate = commit(plan.releaseCommitMessage!);
    for (const tag of plan.gitTags) {
      git(cwd, 'tag', '-a', tag, '-m', `Image: registry.example.test/sample/app@sha256:${'a'.repeat(64)}`);
    }
    const next = await release.createReleasePlan({
      cwd,
      sourceSha: candidate,
      onboardingSha: plan.apps[0].baselineSha
    });
    expect(next.status).toBe('no-release');
    expect(next.apps.map(({ currentVersion }) => currentVersion)).toEqual(['1.3.0', '2.1.5', '4.2.0']);
  }
);

test.each([
  {
    name: 'cross-app release notes',
    change: () =>
      write(frontendChangelog, readFileSync(join(cwd, frontendChangelog), 'utf8') + '\n- feat: retry `idle` jobs\n'),
    error: /apps\/front-office\/CHANGELOG\.md/
  },
  {
    name: 'missing changelog history',
    change: () =>
      write(
        backendChangelog,
        readFileSync(join(cwd, backendChangelog), 'utf8').replace('- fix: record jobs that are waiting\n', '')
      ),
    error: /apps\/queue-runner\/CHANGELOG\.md/
  },
  {
    name: 'a wrong planned version',
    change: () => manifest(backendManifest, backend, '9.0.0', { [shared]: 'workspace:*' }),
    error: /apps\/queue-runner\/package\.json must declare version 1\.3\.0/
  },
  {
    name: 'a change to another manifest field',
    change: () => manifest(backendManifest, backend, '1.3.0'),
    error: /apps\/queue-runner\/package\.json must change only its version field/
  },
  {
    name: 'an unrelated manifest edit marked assume-unchanged',
    setup: () => git(cwd, 'update-index', '--assume-unchanged', sharedManifest),
    change: () => manifest(sharedManifest, shared, '0.3.1'),
    error: /packages\/shared\/package\.json/
  },
  {
    name: 'a lockfile change hidden by Git line-ending normalization',
    setup: () => git(cwd, 'config', 'core.autocrlf', 'true'),
    change: () => write('pnpm-lock.yaml', 'lockfileVersion: 9.0\r\n'),
    error: /pnpm-lock\.yaml/
  },
  {
    name: 'an untracked stray file',
    change: () => write('stray\nfile.txt', 'unexpected output'),
    error: /stray\\nfile\.txt/
  },
  {
    name: 'a changelog file-mode change',
    change: () => chmodSync(join(cwd, frontendChangelog), 0o755),
    error: /apps\/front-office\/CHANGELOG\.md/
  },
  {
    name: 'an unconsumed changeset',
    change: () => write('.changeset/release-%40sample%2Fbackend.md', 'unconsumed changeset'),
    error: /\.changeset\/release-%40sample%2Fbackend\.md/
  }
])('rejects $name during candidate verification', async ({ setup, change, error }) => {
  const plan = await fixturePlan({ versionFixture: true });
  write('node_modules/install-marker', 'installed once');
  setup?.();
  const before = snapshot();

  await expect(
    release.versionReleaseCheckout({ cwd, plan }, (state, stage) => {
      if (state === 'Starting' && stage === 'candidate verification') change();
    })
  ).rejects.toThrow(error);

  const after = snapshot();
  expect(after.refs).toBe(before.refs);
  expect(after.head).toEqual(before.head);
  expect(after.index).toEqual(before.index);
  expect(after.inputs).toEqual(before.inputs);
  expect(readFileSync(join(cwd, 'node_modules/install-marker'), 'utf8')).toBe('installed once');
  expect(readdirSync(temporaryRoot)).toEqual([]);
});

test('leaves an existing ignored changelog symlink and its target intact', async () => {
  const plan = await fixturePlan({ versionFixture: true });
  write('.gitignore', `node_modules/\n/${frontendChangelog}\n`);
  const sourceSha = commit('build: ignore a local changelog');
  write('../other-notes.md', 'Preserve existing notes\n');
  symlinkSync(join(fixture, 'other-notes.md'), join(cwd, frontendChangelog));
  const before = snapshot();

  await expect(release.versionReleaseCheckout({ cwd, plan: { ...plan, sourceSha } })).rejects.toThrow(
    `${frontendChangelog} must be absent.`
  );

  expect(snapshot()).toEqual(before);
  expect(readFileSync(join(cwd, frontendChangelog), 'utf8')).toBe('Preserve existing notes\n');
});

test('rejects automatic Changesets commits before versioning', async () => {
  const plan = await fixturePlan({ versionFixture: true });
  const config = JSON.parse(readFileSync(join(cwd, configFile), 'utf8'));
  write(configFile, JSON.stringify({ ...config, commit: true }));
  const sourceSha = commit('build: enable Changesets commits');
  const before = snapshot();

  await expect(release.versionReleaseCheckout({ cwd, plan: { ...plan, sourceSha } })).rejects.toThrow(
    'Set commit to false in .changeset/config.json before versioning.'
  );

  expect(snapshot()).toEqual(before);
});
