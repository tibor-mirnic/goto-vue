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
import { assembleReleasePlan } from '@changesets/assemble-release-plan';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import * as release from '../../release.ts';
import { applyCandidateChangesets } from '../changesets.ts';
import { inspectTrustedHotfix } from '../hotfixContext.ts';
import { createHotfixReleasePlan } from '../hotfixPlan.ts';
import { selectStableRelease } from '../plan.ts';
import { createReleaseCandidate, prepareStableRelease } from '../preparation.ts';

vi.mock('@changesets/assemble-release-plan', async (importOriginal) => {
  const native = await importOriginal<typeof import('@changesets/assemble-release-plan')>();
  return {
    ...native,
    assembleReleasePlan: vi.fn(native.assembleReleasePlan).mockImplementation((...args) => {
      const result = native.assembleReleasePlan(...args);
      // Snapshot entries must go to application with their native versions intact.
      if (args[4]) result.releases.forEach((entry) => Object.freeze(entry));
      return result;
    })
  };
});
vi.mock('../changesets.ts', { spy: true });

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
const formatterPackage = 'node_modules/vite-plus';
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
  existingChangelog = oldChangelog,
  backendVersion = '1.2.3'
}: {
  fixed?: string[][];
  existingInput?: { path: string; content: string };
  versionFixture?: boolean;
  existingChangelog?: string;
  backendVersion?: string;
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
  manifest(backendManifest, backend, backendVersion, { [shared]: 'workspace:*' });
  manifest(frontendManifest, frontend, '2.1.4', { [shared]: 'workspace:*' });
  manifest(sharedManifest, shared, '0.3.0');
  if (versionFixture) {
    manifest(unaffectedManifest, '@sample/scheduler', '4.2.0');
    write(backendChangelog, existingChangelog);
    write('pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
    mkdirSync(join(cwd, 'node_modules'), { recursive: true });
    symlinkSync(installedFormatter, join(cwd, formatterPackage), 'dir');
  }
  const onboardingSha = commit('build: establish a workspace');

  write('packages/shared/src/index.ts', 'correct job status');
  commit('fix: correct job status');
  write('apps/queue-runner/src/worker.ts', 'retry empty jobs');
  const sourceSha = commit(versionFixture ? 'feat: retry `idle` jobs' : 'feat: retry empty jobs');
  git(cwd, 'tag', 'onboarding', onboardingSha);
  const stable = await selectStableRelease({ cwd, sourceSha, onboardingSha });
  return { sourceSha, onboardingSha, stable };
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
const stableBaseVersion = '1.2.3';
const stableBaseTag = `${backend}-v${stableBaseVersion}`;
const targetVersion = '1.2.4';
const activeHotfixBranches = [{ packageName: backend, targetVersion, branchRef: hotfixBranch }];
const imageAnnotation = `Image: registry.example/team/backend@sha256:${'a'.repeat(64)}`;

const startHotfix = async () => {
  await fixturePlan({ versionFixture: true, backendVersion: '1.2.2' });
  manifest(backendManifest, backend, stableBaseVersion, { [shared]: 'workspace:*' });
  const baseSha = commit(`chore: release 1 app\n\n${backend}:v${stableBaseVersion}`);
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

test('prepares and retries native hotfix snapshots through .10', { timeout: 60_000 }, async () => {
  await startHotfix();
  const assemble = vi.mocked(assembleReleasePlan);
  const apply = vi.mocked(applyCandidateChangesets);
  const prepare = async (
    options: ReturnType<typeof hotfixOptions>,
    version: string,
    oldVersion: string,
    counter: number
  ) => {
    assemble.mockClear();
    apply.mockClear();
    const candidate = await createReleaseCandidate(options);
    expect(assemble).toHaveBeenCalledTimes(1);
    const [, , config, preState, snapshot] = assemble.mock.calls[0];
    expect(snapshot).toEqual({ tag: `hotfix.${counter}` });
    expect(config.snapshot).toEqual({ useCalculatedVersion: true, prereleaseTemplate: '{tag}' });
    expect(preState).toBeUndefined();
    const nativePlan = assemble.mock.results[0].value;
    expect(nativePlan.releases).toEqual([
      expect.objectContaining({ name: backend, type: 'patch', oldVersion, newVersion: version })
    ]);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][2].releasePlan).toBe(nativePlan);
    expect(apply.mock.calls[0][2].snapshot).toBe(true);
    if (!candidate || !('candidateSha' in candidate)) throw new Error('Expected a hotfix candidate.');
    return candidate;
  };
  const configPath = join(cwd, configFile);
  const config = readFileSync(configPath);
  const inputs = readdirSync(join(cwd, '.changeset')).sort();
  const readme = readFileSync(join(cwd, '.changeset/README.md'));
  chmodSync(configPath, 0o664);
  const baseTagSha = git(cwd, 'rev-parse', stableBaseTag);
  const hotfixVersions: string[] = [];
  let originalAttempt: Parameters<typeof inspectTrustedHotfix>[1] | undefined;
  for (let counter = 1; counter <= 10; counter++) {
    if (counter > 1) git(cwd, 'switch', '-q', 'customer-recovery');
    write('apps/queue-runner/src/worker.ts', `recover queued jobs ${counter}`);
    const subject = `fix: recover queued jobs ${counter}`;
    const sourceSha = commit(subject);
    if (counter === 2) git(cwd, 'switch', '-q', '--detach', sourceSha);
    const options = hotfixOptions(sourceSha);
    const version = `${targetVersion}-hotfix.${counter}`;
    const oldVersion = hotfixVersions[0] ?? stableBaseVersion;
    hotfixVersions.unshift(version);
    const tag = `${backend}-${version}`;
    const candidate = await prepare(options, version, oldVersion, counter);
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
    const changelog = git(cwd, 'show', `HEAD:${backendChangelog}`);
    const entries = [...changelog.matchAll(/^## (.+)$/gm)].map(([, entry]) => entry);
    expect(entries).toEqual([...hotfixVersions, stableBaseVersion]);
    for (const [index, heading] of hotfixVersions.entries()) {
      expect(changelog).toContain(
        `## ${heading}\n\n### Patch Changes\n\n- fix: recover queued jobs ${counter - index}`
      );
    }
    expect(changelog).toContain(oldReleaseEntry.trimEnd());
    expect(JSON.parse(git(cwd, 'show', `HEAD:${backendManifest}`)).version).toBe(version);
    expect(git(cwd, 'rev-parse', stableBaseTag)).toBe(baseTagSha);
    expect(readFileSync(configPath)).toEqual(config);
    expect(readdirSync(join(cwd, '.changeset')).sort()).toEqual(inputs);
    expect(readFileSync(join(cwd, '.changeset/README.md'))).toEqual(readme);
    expect(statSync(configPath).mode & 0o777).toBe(0o664);
    expect(readFileSync(join(cwd, 'node_modules/install-marker'), 'utf8')).toBe('installed once');
    expect(git(cwd, 'status', '--porcelain=v1')).toBe('');
    expect(readdirSync(temporaryRoot)).toEqual([]);

    if (counter === 1) {
      git(cwd, 'switch', '-q', '--detach', sourceSha);
      await expect(prepare(options, version, oldVersion, counter)).resolves.toEqual(candidate);
      originalAttempt = { ...options.hotfix, baseTagSha, candidateSha: candidate.candidateSha };
    }
    git(cwd, 'update-ref', hotfixBranch, candidate.candidateSha, sourceSha);
    git(cwd, 'tag', '-a', tag, '-m', imageAnnotation, candidate.candidateSha);
  }
  if (!originalAttempt) throw new Error('Expected a saved hotfix attempt.');
  assemble.mockClear();
  apply.mockClear();
  expect(inspectTrustedHotfix(cwd, originalAttempt).plan).toMatchObject({
    status: 'release',
    version: `${targetVersion}-hotfix.1`,
    candidateSha: originalAttempt.candidateSha
  });
  expect(assemble).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
});

test('prepares a hotfix without creating Changesets files or rewriting config', async () => {
  await startHotfix();
  const options = hotfixOptions(commitHotfix());
  const paths = [join(cwd, '.changeset'), join(cwd, configFile)];
  const earlier = new Date('2022-03-01T00:00:00Z');
  for (const path of paths) utimesSync(path, earlier, earlier);
  const before = snapshot();

  await expect(createReleaseCandidate(options)).resolves.toHaveProperty('candidateSha');

  const after = snapshot();
  expect(after.inputs).toEqual(before.inputs);
  expect(after.configFile).toEqual(before.configFile);
  for (const path of paths) expect(statSync(path).mtimeMs).toBe(earlier.valueOf());
});

test.each([
  ['baseTag', `${backend}-${stableBaseVersion}`],
  ['baseTagSha', '1'.repeat(40)],
  ['baseSha', '2'.repeat(40)],
  ['branchRef', 'refs/heads/other-customer'],
  ['sourceSha', '3'.repeat(40)],
  ['packageName', frontend],
  ['version', `${targetVersion}-hotfix.2`],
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

test('checks the pinned hotfix base again before writing release files', async () => {
  const baseSha = await startHotfix();
  const options = hotfixOptions(commitHotfix());
  const before = snapshot();

  await expect(
    createReleaseCandidate(options, (state, stage) => {
      if (state === 'Starting' && stage === 'Changesets version') {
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
  unlinkSync(join(cwd, formatterPackage));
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

test('leaves the checkout intact when the configured hotfix changelog module cannot load', async () => {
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

  await expect(createReleaseCandidate(options)).rejects.toThrow('Fixture changelog stopped');

  expect(snapshot()).toEqual({
    ...before,
    status: 'M .changeset/config.json',
    configFile: Buffer.from(changedConfig)
  });
  expect(readdirSync(temporaryRoot)).toEqual([]);
});

const prepareStableCandidate = async (
  { cwd, source, sourceRef }: { cwd: string; source: Awaited<ReturnType<typeof fixturePlan>>; sourceRef?: string },
  report?: Parameters<typeof prepareStableRelease>[1]
) => {
  const stable =
    source.stable.history.sourceSha === source.sourceSha
      ? source.stable
      : await selectStableRelease({ cwd, sourceSha: source.sourceSha, onboardingSha: source.onboardingSha });
  return prepareStableRelease({ cwd, sourceRef, stable }, report);
};

test('reports a missing Vite+ formatter without falling back or versioning files', async () => {
  const source = await fixturePlan();
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source })).rejects.toThrow(
    'The Vite+ formatter is unavailable in the release workspace.'
  );
  expect(snapshot()).toEqual(before);
  expect(readdirSync(temporaryRoot)).toEqual([]);
});

test.each(['feature/palette', 'fix/palette'])('rejects attached %s even at the planned SHA', async (branch) => {
  const source = await fixturePlan();
  git(cwd, 'switch', '-qc', branch);
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source, sourceRef: mainRef })).rejects.toThrow(
    'Release preparation requires main.'
  );
  expect(snapshot()).toEqual(before);
});

test.each(['refs/pull/42/merge', 'refs/heads/feature/palette', 'refs/heads/fix/palette'])(
  'rejects CI source %s even with an attached main checkout',
  async (sourceRef) => {
    const source = await fixturePlan();
    const before = snapshot();

    await expect(prepareStableCandidate({ cwd, source, sourceRef })).rejects.toThrow(
      `Received source ref "${sourceRef}"`
    );
    expect(snapshot()).toEqual(before);
  }
);

test('checks a detached main checkout using the supplied CI source ref and local main', async () => {
  const source = await fixturePlan({ versionFixture: true });
  git(cwd, 'switch', '-q', '--detach');
  const before = snapshot();

  const result = await prepareStableCandidate({ cwd, source, sourceRef: mainRef });

  expect(result).toMatchObject({ preparationDir: realpathSync(cwd), sourceSha: source.sourceSha });
  expect(git(cwd, 'rev-parse', 'HEAD^')).toBe(source.sourceSha);
  expect(git(cwd, 'rev-parse', '--symbolic-full-name', 'HEAD')).toBe('HEAD');
  const after = snapshot();
  expect(after.refs).toBe(before.refs);
  expect(after.status).toBe('');
});

test('rejects a detached HEAD without the CI source ref', async () => {
  const source = await fixturePlan();
  git(cwd, 'switch', '-q', '--detach');
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source })).rejects.toThrow(
    'A detached main checkout needs sourceRef "refs/heads/main".'
  );
  expect(snapshot()).toEqual(before);
});

test.each(['missing', 'stale'])('rejects a detached main checkout when local main is %s', async (mode) => {
  const source = await fixturePlan();
  git(cwd, 'switch', '-q', '--detach');
  if (mode === 'missing') git(cwd, 'branch', '-D', 'main');
  else git(cwd, 'branch', '-f', 'main', 'onboarding');
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source, sourceRef: mainRef })).rejects.toThrow(
    'The initial checkout must provide a local main branch at the planned SHA.'
  );
  expect(snapshot()).toEqual(before);
});

test('uses the full main branch ref when a tag also has that name', async () => {
  const source = await fixturePlan({ versionFixture: true });
  git(cwd, 'tag', 'main', 'onboarding');
  const tag = git(cwd, 'rev-parse', 'refs/tags/main');

  await expect(prepareStableCandidate({ cwd, source })).resolves.toHaveProperty('candidateSha');

  expect(git(cwd, 'rev-parse', `${mainRef}^`)).toBe(source.sourceSha);
  expect(git(cwd, 'rev-parse', 'refs/tags/main')).toBe(tag);
});

test('prepares from the committed stable branch and gives independent attempts the committed identity', async () => {
  const source = await fixturePlan({ versionFixture: true });
  const identity = { name: 'Sample Release Bot', email: 'release@example.test' };
  const branchRef = 'refs/heads/releases/stable';
  const config = JSON.parse(readFileSync(join(cwd, configFile), 'utf8'));
  write(configFile, JSON.stringify({ ...config, baseBranch: 'releases/stable' }));
  write('ci-cd/release.yaml', JSON.stringify({ schemaVersion: 1, git: { identity } }));
  source.sourceSha = commit('ci: configure stable releases');
  git(cwd, 'branch', 'releases/stable', source.sourceSha);

  await expect(prepareStableCandidate({ cwd, source, sourceRef: mainRef })).rejects.toThrow(branchRef);
  git(cwd, 'switch', '-q', '--detach', source.sourceSha);
  vi.stubEnv('GIT_COMMITTER_NAME', 'Unrelated Runner');
  const first = await prepareStableCandidate({ cwd, source, sourceRef: branchRef });
  const candidateSha = git(cwd, 'rev-parse', 'HEAD');
  const author = git(cwd, 'show', '-s', '--format=%an <%ae>%n%cn <%ce>', candidateSha);
  const expected = `${identity.name} <${identity.email}>`;
  expect(author).toBe(`${expected}\n${expected}`);
  expect(first).toMatchObject({ candidateSha });
  git(cwd, 'reset', '-q', '--hard', source.sourceSha);
  vi.stubEnv('GIT_COMMITTER_NAME', 'Different Runner');

  const retry = await prepareStableCandidate({ cwd, source, sourceRef: branchRef });
  expect(retry).toMatchObject({ candidateSha });
  expect(git(cwd, 'rev-parse', branchRef, mainRef)).toBe(`${source.sourceSha}\n${source.sourceSha}`);
});

test('rejects a clean main checkout when HEAD has moved since planning', async () => {
  const source = await fixturePlan();
  write('README.md', 'Updated guide\n');
  const head = commit('docs: update the guide');
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source })).rejects.toThrow(
    `Checkout HEAD ${head} does not match planned source ${source.sourceSha}.`
  );
  expect(snapshot()).toEqual(before);
});

test.each(['staged', 'unstaged', 'untracked'])('rejects a main checkout with %s changes', async (dirty) => {
  const source = await fixturePlan();
  const untracked = '.changeset/local.md';
  if (dirty === 'untracked') write(untracked, 'Local release notes\n');
  else manifest(backendManifest, backend, '9.0.0');
  if (dirty === 'staged') git(cwd, 'add', backendManifest);
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source })).rejects.toThrow(
    'Release preparation requires a clean checkout.'
  );
  expect(snapshot()).toEqual(before);
  if (dirty === 'untracked') expect(readFileSync(join(cwd, untracked), 'utf8')).toBe('Local release notes\n');
});

test('rejects an extra workspace release before writing candidate files', async () => {
  const source = await fixturePlan({ fixed: [[backend, shared]] });
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source })).rejects.toThrow(
    /Changesets differs from the release plan[\s\S]*@sample\/shared/
  );

  expect(readdirSync(temporaryRoot)).toEqual([]);
  expect(snapshot()).toEqual(before);
});

test('rejects version changes to eligible apps from a fixed group before writing candidate files', async () => {
  const source = await fixturePlan({ fixed: [[backend, frontend]] });
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source })).rejects.toThrow(
    /Changesets differs from the release plan[\s\S]*Expected: @sample\/backend minor 1\.2\.3 → 1\.3\.0[\s\S]*Actual: @sample\/backend minor 2\.1\.4 → 2\.2\.0/
  );
  expect(readdirSync(temporaryRoot)).toEqual([]);
  expect(snapshot()).toEqual(before);
});

test('rejects a preexisting patch even when it leaves the planned releases unchanged', async () => {
  const path = '.changeset/manual-fix.md';
  const content = `---\n"${backend}": patch\n---\n\nUpdate worker notes.\n`;
  const source = await fixturePlan({
    existingInput: { path, content }
  });
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source })).rejects.toThrow(
    'The checkout contains unexpected Changesets input: manual-fix.'
  );
  expect(readdirSync(temporaryRoot)).toEqual([]);
  expect(snapshot()).toEqual(before);
  expect(readFileSync(join(cwd, path), 'utf8')).toBe(content);
});

test('rejects preexisting release input named after a legacy generated file', async () => {
  const path = '.changeset/release-%40sample%2Fbackend.md';
  const source = await fixturePlan({
    existingInput: {
      path,
      content: `---\n"${backend}": minor\n---\n\nfix: correct job status\n\nfeat: retry empty jobs\n`
    }
  });

  await expect(prepareStableCandidate({ cwd, source })).rejects.toThrow(
    'The checkout contains unexpected Changesets input: release-%40sample%2Fbackend.'
  );
  expect(readdirSync(temporaryRoot)).toEqual([]);
});

test('rejects an ignored empty Changesets input in the prerelease directory', async () => {
  const source = await fixturePlan({ versionFixture: true });
  const path = '.changeset/pre/local-notes.md';
  const content = '---\n---\n\nLocal notes.\n';
  write('.gitignore', `node_modules/\n/${path}\n`);
  const sourceSha = commit('build: ignore local release notes');
  write(path, content);
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source: { ...source, sourceSha } })).rejects.toThrow(
    'The checkout contains unexpected Changesets input: pre/local-notes.'
  );
  expect(snapshot()).toEqual(before);
  expect(readFileSync(join(cwd, path), 'utf8')).toBe(content);
});

test('preserves changelog history without attributing a new release to a removed Changesets file', async () => {
  const source = await fixturePlan({ versionFixture: true });
  const path = '.changeset/release-%40sample%2Fbackend.md';
  write(path, `---\n"${backend}": patch\n---\n\nHistorical release input.\n`);
  const historySha = commit('chore: record old Changesets input');
  unlinkSync(join(cwd, path));
  const sourceSha = commit('chore: remove old Changesets input');

  await expect(prepareStableCandidate({ cwd, source: { ...source, sourceSha } })).resolves.toHaveProperty(
    'candidateSha'
  );

  const changelog = readFileSync(join(cwd, backendChangelog), 'utf8');
  expect(changelog).toContain('### Minor Changes\n\n- fix: correct job status');
  expect(changelog).toContain(oldReleaseEntry);
  expect(changelog).not.toContain(historySha.slice(0, 7));
});

test.each([
  { mode: 'pre', tag: 'next' },
  { mode: 'exit', tag: 'next', initialVersions: { [backend]: '1.2.3', [frontend]: '2.1.4' }, changesets: [] }
])('rejects prerelease state in $mode mode before invoking Changesets', async (state) => {
  const path = '.changeset/pre.json';
  const source = await fixturePlan({ existingInput: { path, content: JSON.stringify(state) } });

  await expect(prepareStableCandidate({ cwd, source })).rejects.toThrow(
    `The source checkout contains prerelease state at ${path}.`
  );
  expect(readdirSync(temporaryRoot)).toEqual([]);
});

test('skips preparation when there is no release', async () => {
  const source = await fixturePlan();
  const onboardingSha = source.onboardingSha;
  const emptyPlan = await release.createReleasePlan({ cwd, sourceSha: onboardingSha, onboardingSha });
  const report = vi.fn();

  await expect(
    prepareStableCandidate({ cwd, source: { ...source, sourceSha: onboardingSha } }, report)
  ).resolves.toEqual(emptyPlan);
  expect(readdirSync(temporaryRoot)).toEqual([]);
  expect(report).not.toHaveBeenCalled();
});

test('leaves the source checkout unchanged on invalid Changesets config', async () => {
  const source = await fixturePlan();
  write(configFile, '{ invalid config }');
  const sourceSha = commit('build: change the release configuration');
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source: { ...source, sourceSha } })).rejects.toThrow(
    `failed during release checkout for "${sourceSha}". Invalid JSON in ${sourceSha}:${configFile}.`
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
    const source = await fixturePlan({ versionFixture: true, existingChangelog });
    if (detached) git(cwd, 'switch', '-q', '--detach');
    const before = snapshot();
    const lockfile = readFileSync(join(cwd, 'pnpm-lock.yaml'));
    const unaffected = [unaffectedManifest, sharedManifest].map((path) => readFileSync(join(cwd, path)));
    write('node_modules/install-marker', 'installed once');
    const report = vi.fn();

    const result = await prepareStableCandidate({ cwd: join(cwd, 'apps'), source, sourceRef: mainRef }, report);

    expect(result).toMatchObject({ preparationDir: realpathSync(cwd), sourceSha: source.sourceSha });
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
    const after = snapshot();
    expect(after.config).toEqual(before.config);
    expect(after.configFile).toEqual(before.configFile);
    expect(after.inputs).toEqual(before.inputs);
    expect(after.status).toBe('');
    expect(git(cwd, 'diff', '--name-only', source.sourceSha, 'HEAD').split('\n')).toEqual(
      [backendChangelog, backendManifest, frontendChangelog, frontendManifest].sort()
    );
    expect(report.mock.calls).toEqual([
      ['Starting', 'release checkout'],
      ['Completed', 'release checkout'],
      ['Starting', 'Changesets version', [backend, frontend]],
      ['Completed', 'Changesets version', [backend, frontend]],
      ['Starting', 'changelog formatting', [backend, frontend]],
      ['Completed', 'changelog formatting', [backend, frontend]],
      ['Starting', 'candidate verification', [backend, frontend]],
      ['Completed', 'candidate verification', [backend, frontend]],
      ['Starting', 'candidate commit', [backend, frontend]],
      ['Completed', 'candidate commit', [backend, frontend]]
    ]);

    const candidate = git(cwd, 'rev-parse', 'HEAD');
    for (const tag of result.gitTags) {
      git(cwd, 'tag', '-a', tag, '-m', `Image: registry.example.test/sample/app@sha256:${'a'.repeat(64)}`);
    }
    const next = await release.createReleasePlan({
      cwd,
      sourceSha: candidate,
      onboardingSha: source.onboardingSha
    });
    expect(next.status).toBe('no-release');
    expect(next.apps.map(({ currentVersion }) => currentVersion)).toEqual(['1.3.0', '2.1.5', '4.2.0']);
  }
);

test.each([
  {
    name: 'cross-app release notes before formatting',
    stage: 'changelog formatting',
    change: () =>
      write(frontendChangelog, readFileSync(join(cwd, frontendChangelog), 'utf8') + '\n- feat: retry `idle` jobs\n'),
    error: /apps\/front-office\/CHANGELOG\.md changed before changelog formatting/
  },
  {
    name: 'cross-app release notes',
    change: () =>
      write(frontendChangelog, readFileSync(join(cwd, frontendChangelog), 'utf8') + '\n- feat: retry `idle` jobs\n'),
    error: /apps\/front-office\/CHANGELOG\.md changed after changelog formatting/
  },
  {
    name: 'a missing planned version entry',
    change: () =>
      write(backendChangelog, readFileSync(join(cwd, backendChangelog), 'utf8').replace('## 1.3.0', '## 9.0.0')),
    error: /apps\/queue-runner\/CHANGELOG\.md must contain exactly one entry for @sample\/backend 1\.3\.0/
  },
  {
    name: 'a duplicate planned version entry with different notes',
    change: () =>
      write(
        backendChangelog,
        readFileSync(join(cwd, backendChangelog), 'utf8').replace('## 1.2.3', '## 1.3.0\n\n- Duplicate\n\n## 1.2.3')
      ),
    error: /apps\/queue-runner\/CHANGELOG\.md must contain exactly one entry for @sample\/backend 1\.3\.0/
  },
  {
    name: 'rewritten changelog history',
    change: () =>
      write(
        backendChangelog,
        readFileSync(join(cwd, backendChangelog), 'utf8').replace('jobs that are waiting', 'completed jobs')
      ),
    error:
      /apps\/queue-runner\/CHANGELOG\.md must preserve its existing content and place the new entry before older versions/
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
  }
])('rejects $name during preparation', async ({ setup, stage = 'candidate verification', change, error }) => {
  const source = await fixturePlan({ versionFixture: true });
  write('node_modules/install-marker', 'installed once');
  setup?.();
  const before = snapshot();

  await expect(
    prepareStableCandidate({ cwd, source }, (state, currentStage) => {
      if (state === 'Starting' && currentStage === stage) change();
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

test('rejects and preserves a Changesets input created during candidate verification', async () => {
  const source = await fixturePlan({ versionFixture: true });
  const before = snapshot();
  const path = '.changeset/new-release.md';
  const content = `---\n"${backend}": patch\n---\n\nNew work.\n`;

  await expect(
    prepareStableCandidate({ cwd, source }, (state, stage) => {
      if (state === 'Starting' && stage === 'candidate verification') write(path, content);
    })
  ).rejects.toThrow('The checkout contains unexpected Changesets input: new-release.');

  const after = snapshot();
  expect(after.refs).toBe(before.refs);
  expect(after.head).toEqual(before.head);
  expect(after.index).toEqual(before.index);
  expect(readFileSync(join(cwd, path), 'utf8')).toBe(content);
});

test('leaves an existing ignored changelog symlink and its target intact', async () => {
  const source = await fixturePlan({ versionFixture: true });
  write('.gitignore', `node_modules/\n/${frontendChangelog}\n`);
  const sourceSha = commit('build: ignore a local changelog');
  write('../other-notes.md', 'Preserve existing notes\n');
  symlinkSync(join(fixture, 'other-notes.md'), join(cwd, frontendChangelog));
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source: { ...source, sourceSha } })).rejects.toThrow(
    `${frontendChangelog} must be absent.`
  );

  expect(snapshot()).toEqual(before);
  expect(readFileSync(join(cwd, frontendChangelog), 'utf8')).toBe('Preserve existing notes\n');
});

test('rejects automatic Changesets commits before versioning', async () => {
  const source = await fixturePlan({ versionFixture: true });
  const config = JSON.parse(readFileSync(join(cwd, configFile), 'utf8'));
  write(configFile, JSON.stringify({ ...config, commit: true }));
  const sourceSha = commit('build: enable Changesets commits');
  const before = snapshot();

  await expect(prepareStableCandidate({ cwd, source: { ...source, sourceSha } })).rejects.toThrow(
    'Set commit to false in .changeset/config.json before versioning.'
  );

  expect(snapshot()).toEqual(before);
});
