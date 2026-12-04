import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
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

const backend = '@sample/backend';
const frontend = '@sample/frontend';
const shared = '@sample/shared';
const backendManifest = 'apps/queue-runner/package.json';
const frontendManifest = 'apps/front-office/package.json';
const configFile = '.changeset/config.json';
const mainRef = 'refs/heads/main';
const changesetsPackage = 'node_modules/@changesets/cli';
const installedChangesets = fileURLToPath(new URL(`../../../${changesetsPackage}`, import.meta.url));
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
  existingInput
}: { fixed?: string[][]; existingInput?: { path: string; content: string } } = {}) => {
  write('package.json', JSON.stringify({ name: 'sample-workspace', private: true }));
  write('pnpm-workspace.yaml', 'packages: [apps/*, packages/*]\n');
  write('.gitignore', 'node_modules/\n');
  write(configFile, JSON.stringify({ baseBranch: 'main', privatePackages: { version: true, tag: false }, fixed }));
  write('.changeset/README.md', 'Release notes live in this directory.\n');
  if (existingInput) write(existingInput.path, existingInput.content);
  manifest(backendManifest, backend, '1.2.3', { [shared]: 'workspace:*' });
  manifest(frontendManifest, frontend, '2.1.4', { [shared]: 'workspace:*' });
  manifest('packages/shared/package.json', shared, '0.3.0');
  const onboardingSha = commit('build: establish a workspace');

  write('packages/shared/src/index.ts', 'correct job status');
  commit('fix: correct job status');
  write('apps/queue-runner/src/worker.ts', 'retry empty jobs');
  const sourceSha = commit('feat: retry empty jobs');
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
