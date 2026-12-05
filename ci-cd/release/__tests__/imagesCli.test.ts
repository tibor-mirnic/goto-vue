import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import { readPublishedRelease } from '../../deploy/publishedRelease.ts';
import { readReleaseHistory } from '../history.ts';
import { inspectTrustedHotfix, readHotfixContext } from '../hotfixContext.ts';
import { createCandidateImageManifest } from '../imageStage.ts';
import { createReleaseCandidate } from '../preparation.ts';
import { verifyPublicationInputs } from '../publicationInputs.ts';
import { createFaultEnvironment } from './rehearsal/publicationHarness.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const namespace = 'registry.example/team';
const apps = [
  { packageName: '@demo/api', directory: 'apps/service', version: '0.0.1' },
  { packageName: '@demo/web', directory: 'apps/frontend', version: '0.0.1' }
];
const admin = { packageName: '@demo/admin', directory: 'services/admin', version: '0.0.1' };
const adminRepositoryPath = 'products/control-panel';
let fixture: string;
let cwd: string;
let remote: string;
let preparation: string;
let registry: string;
let receipts: string;
let scratch: string;

const git = (...args: string[]) =>
  execFileSync(
    'git',
    [
      '--no-optional-locks',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Release Fixture',
      '-c',
      'user.email=fixture@example.test',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgsign=false',
      ...args
    ],
    { cwd, encoding: 'utf8', env: gitEnvironment, stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();

const write = (path: string, contents: string, mode?: number) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, { mode });
};

const commit = (message: string) => {
  git('add', '.');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};

const run = (args: string[], mode = '', toolEnvironment: NodeJS.ProcessEnv = {}) =>
  spawnSync(join(root, 'node_modules/.bin/vpx'), ['--silent', join(root, 'ci-cd/release.ts'), ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...gitEnvironment,
      PATH: [join(fixture, 'bin'), gitEnvironment.PATH].join(delimiter),
      ...toolEnvironment,
      TMPDIR: scratch,
      NODE_DISABLE_COMPILE_CACHE: '1',
      RELEASE_FIXTURE: fixture,
      RELEASE_FIXTURE_MODE: mode
    }
  });

const imageArgs = (sourceSha: string, receiptDir = receipts) => [
  '--images',
  preparation,
  '--source-sha',
  sourceSha,
  '--registry-namespace',
  namespace,
  '--receipt-dir',
  receiptDir,
  '--builder',
  'fixture-builder'
];

const publishArgs = (sourceSha: string, manifest: string) => [
  '--publish',
  preparation,
  manifest,
  '--source-sha',
  sourceSha,
  '--source-ref',
  'refs/heads/main',
  '--registry-namespace',
  namespace,
  '--receipt-dir',
  receipts
];

const manifestFor = (name: string, version: string) => JSON.stringify({ name, version });
const digestOf = (name: string, version: string) =>
  `sha256:${createHash('sha256').update(manifestFor(name, version)).digest('hex')}`;

const expectedImages = (candidateSha: string, selected: typeof apps) =>
  selected.map((app) => ({
    ...app,
    repository: `${namespace}/${app.packageName.slice(1)}`,
    candidateTag: `candidate-${candidateSha}`,
    digest: digestOf(app.packageName, app.version)
  }));

const initializeWorkspace = (customLayout = false) => {
  write(join(cwd, 'package.json'), JSON.stringify({ name: 'sample-workspace', private: true }));
  write(join(cwd, 'pnpm-workspace.yaml'), customLayout ? 'packages: [services/*]\n' : 'packages: [apps/*]\n');
  write(join(cwd, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  write(join(cwd, '.gitignore'), 'node_modules/\ndist/\n');
  write(join(cwd, '.changeset/README.md'), 'Release notes live here.\n');
  write(
    join(cwd, '.changeset/config.json'),
    JSON.stringify({
      baseBranch: 'main',
      changelog: '@changesets/cli/changelog',
      privatePackages: { version: true, tag: false },
      commit: false
    })
  );
  for (const { packageName, directory } of customLayout ? [admin] : apps) {
    write(join(cwd, directory, 'package.json'), JSON.stringify({ name: packageName, version: '0.0.0', private: true }));
    write(join(cwd, directory, customLayout ? 'Containerfile' : 'Dockerfile'), 'FROM scratch\n');
  }
  if (customLayout) {
    write(
      join(cwd, 'ci-cd/release.yaml'),
      [
        'schemaVersion: 1',
        'apps:',
        '  include: [services/*]',
        'images:',
        '  dockerfile: "{appDir}/Containerfile"',
        '  repositories:',
        `    "${admin.packageName}": ${adminRepositoryPath}`,
        ''
      ].join('\n')
    );
    write(join(cwd, admin.directory, 'Containerfile.dockerignore'), 'scratch\n');
  }
  const onboardingSha = commit('build: configure the fixture workspace');
  for (const dependency of ['@changesets/cli', 'vite-plus']) {
    const target = join(cwd, 'node_modules', dependency);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(root, 'node_modules', dependency), target, 'dir');
  }
  return onboardingSha;
};

const prepare = (selected = apps, customLayout = false) => {
  const onboardingSha = initializeWorkspace(customLayout);
  for (const { directory } of selected) write(join(cwd, directory, 'src/index.ts'), 'export const count = 1;\n');
  if (!selected.length) write(join(cwd, 'README.md'), 'A fixture workspace.\n');
  const sourceSha = commit(selected.length ? 'fix: count pending jobs' : 'docs: describe the workspace');
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  git('push', '-qu', 'origin', 'main');
  write(join(cwd, 'dist/kept.txt'), 'ignored host output\n');
  const args = ['--source-sha', sourceSha, '--onboarding-sha', onboardingSha];
  const preview = run(args);
  expect(preview.status, preview.stderr).toBe(0);
  expect(JSON.parse(preview.stdout).status).toBe(selected.length ? 'release' : 'no-release');
  expect(git('rev-parse', 'HEAD')).toBe(sourceSha);
  const result = run(['--prepare', ...args]);
  expect(result.status, result.stderr).toBe(0);
  write(preparation, result.stdout);
  const { candidateSha } = JSON.parse(result.stdout);
  return { sourceSha, candidateSha };
};

const snapshot = () => ({
  head: readFileSync(join(cwd, '.git/HEAD')),
  localRefs: git('show-ref', '--head'),
  remoteRefs: git(`--git-dir=${remote}`, 'show-ref', '--head'),
  index: readFileSync(join(cwd, '.git/index')),
  status: git('status', '--porcelain=v1', '--untracked-files=all', '--ignored'),
  worktree: git('ls-files', '-z')
    .split('\0')
    .filter(Boolean)
    .map((file) => [file, readFileSync(join(cwd, file))]),
  ignoredOutput: readFileSync(join(cwd, 'dist/kept.txt'))
});

const trace = () =>
  existsSync(join(fixture, 'commands')) ? readFileSync(join(fixture, 'commands'), 'utf8').trim().split('\n') : [];

const fakeTool = `#!/usr/bin/env node
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { basename, dirname, join } = require('node:path');
const fixture = process.env.RELEASE_FIXTURE;
const mode = process.env.RELEASE_FIXTURE_MODE;
const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const state = (file) => join(fixture, 'registry', file);
const tagState = (name, tag) => state(mode?.startsWith('hotfix') || !tag.startsWith('candidate-') ? name + ':' + tag : name);
const log = (action, name) => appendFileSync(join(fixture, 'commands'), action + ' ' + name + '\\n');
if (basename(process.argv[1]) === 'docker') {
  assert.deepEqual(args.slice(0, 2), ['buildx', 'build']);
  assert.equal(arg('--builder'), 'fixture-builder');
  const manifest = JSON.parse(readFileSync(join(dirname(arg('--file')), 'package.json'), 'utf8'));
  const shortName = manifest.name.split('/').at(-1);
  log('build', shortName);
  console.log('Buildx fixture output for ' + shortName);
  if (mode === 'fail-second' && shortName === 'web') process.exit(2);
  if (mode === 'hotfix') assert.match(manifest.version, /^0[.]0[.]2-hotfix[.][12]$/);
  else assert.equal(manifest.version, '0.0.1');
  assert.equal(existsSync(join(args.at(-1), 'dist')), false);
  const repositoryPath = mode === 'custom' ? '${adminRepositoryPath}' : manifest.name.slice(1);
  if (mode === 'custom') {
    assert.equal(arg('--file'), join(args.at(-1), '${admin.directory}/Containerfile'));
    assert.equal(readFileSync(arg('--file') + '.dockerignore', 'utf8'), 'scratch\\n');
    assert.equal(existsSync(join(args.at(-1), '.git')), false);
  }
  assert.equal(arg('--output'), 'type=image,name=registry.example/team/' + repositoryPath
    + ',push=true,push-by-digest=true,store=false');
  const body = JSON.stringify({ name: manifest.name, version: manifest.version });
  const digest = 'sha256:' + createHash('sha256').update(body).digest('hex');
  writeFileSync(state(digest), body);
  writeFileSync(state(repositoryPath.split('/').at(-1) + '-repository'), '');
  writeFileSync(arg('--metadata-file'), JSON.stringify({
    'containerimage.digest': digest,
    'containerimage.descriptor': { digest, mediaType: 'application/vnd.oci.image.manifest.v1+json', size: body.length }
  }));
  process.exit(0);
}
const verbose = args.shift() === '--verbose';
const action = verbose ? args.shift() : process.argv[2];
const [reference, tag] = args;
const [, name] = /\\/([^/:@]+)[:@]/.exec(reference);
if (action === 'tag') {
  const candidate = /^candidate-[a-f0-9]{40}$/.test(tag);
  log(candidate ? 'tag' : 'alias', name);
  if (!candidate) assert.match(tag, /^0[.]0[.](?:1|2-hotfix[.][12])$/);
  const digest = reference.split('@')[1];
  const body = readFileSync(state(digest));
  if (
    mode === 'fail-tag' ||
    (mode === 'fail-alias' && !candidate && name === 'web') ||
    (mode === 'hotfix-fail-alias' && !candidate)
  ) process.exit(2);
  writeFileSync(tagState(name, tag), body);
  if (mode === 'move-first' && name === 'web') writeFileSync(state('api'), 'different manifest');
  process.exit(0);
}
assert.equal(action, 'manifest');
log(verbose ? 'confirm-absence' : 'resolve', name);
if (mode === 'lookup-error') {
  console.error('registry unavailable');
  process.exit(1);
}
const candidate = reference.split(':')[1];
const reassignment = join(fixture, 'reassign-on-preflight.json');
if (!verbose && /^0[.]0[.]2-hotfix[.]1$/.test(candidate) && existsSync(reassignment)) {
  writeFileSync(join(fixture, 'hotfix-owners.json'), readFileSync(reassignment));
}
if (existsSync(tagState(name, candidate))) {
  process.stdout.write(readFileSync(tagState(name, candidate)));
} else {
  const repositoryPath = reference.slice('registry.example/'.length, reference.lastIndexOf(':'));
  const endpoint = 'https://registry.example/v2/' + repositoryPath + '/manifests/' + candidate;
  if (verbose) console.error('2026/12/05 01:02:03 <-- 404 ' + endpoint + ' (1ms)');
  const code = existsSync(state(name + '-repository')) ? 'MANIFEST_UNKNOWN' : 'NAME_UNKNOWN';
  console.error('Error: fetching manifest ' + reference + ': GET ' + endpoint + ': ' + code + ': missing tag');
  process.exitCode = 1;
}
`;

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), 'release-images-cli-')));
  cwd = join(fixture, 'candidate');
  remote = join(fixture, 'remote.git');
  preparation = join(fixture, 'preparation.json');
  registry = join(fixture, 'registry');
  receipts = join(fixture, 'receipts');
  scratch = join(fixture, 'scratch');
  for (const directory of [cwd, registry, receipts, scratch]) mkdirSync(directory);
  git('init', '-qb', 'main');
  for (const program of ['docker', 'crane']) write(join(fixture, 'bin', program), fakeTool, 0o755);
  for (const program of ['pnpm', 'npm', 'npx', 'corepack']) {
    write(join(fixture, 'bin', program), '#!/bin/sh\nexit 42\n', 0o755);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

test.each([1, 2])('emits one ordered verified manifest for %i selected apps', (count) => {
  const selected = apps.slice(0, count);
  const { sourceSha, candidateSha } = prepare(selected);
  const before = snapshot();
  const result = run(imageArgs(sourceSha));
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    status: 'release',
    sourceSha,
    candidateSha,
    images: expectedImages(candidateSha, selected)
  });
  expect(result.stderr).toContain('Buildx fixture output for api');
  const names = selected.map(({ packageName }) => packageName.split('/').at(-1));
  expect(trace().filter((line) => line.startsWith('build '))).toEqual(names.map((name) => `build ${name}`));
  expect(trace().slice(-count)).toEqual(names.map((name) => `resolve ${name}`));
  expect(readdirSync(receipts)).toHaveLength(count);
  expect(readdirSync(scratch)).toEqual([]);
  expect(snapshot()).toEqual(before);
});

const setupPublicationInputs = (selected = apps) => {
  const { sourceSha, candidateSha } = prepare(selected);
  const result = run(imageArgs(sourceSha));
  expect(result.status, result.stderr).toBe(0);
  const manifest = join(fixture, 'images.json');
  write(manifest, result.stdout);
  vi.stubEnv('PATH', [join(fixture, 'bin'), gitEnvironment.PATH].join(delimiter));
  vi.stubEnv('RELEASE_FIXTURE', fixture);
  vi.stubEnv('RELEASE_FIXTURE_MODE', '');
  return {
    preparationJson: readFileSync(preparation, 'utf8'),
    imageJson: readFileSync(manifest, 'utf8'),
    options: { cwd, sourceSha, registryNamespace: namespace, receiptDirectory: receipts },
    candidateSha
  };
};

const publicationSnapshot = () => ({
  git: snapshot(),
  files: [registry, receipts].map((directory) =>
    readdirSync(directory)
      .sort()
      .map((file) => [file, readFileSync(join(directory, file))])
  )
});

const saveImageManifest = (args: string[], mode?: string) => {
  const result = run(args, mode);
  expect(result.status, result.stderr).toBe(0);
  const path = join(fixture, 'images.json');
  write(path, result.stdout);
  return path;
};

const expectedPublishedImages = (candidateSha: string, selected: typeof apps) =>
  expectedImages(candidateSha, selected).map((image) => ({
    ...image,
    gitTag: `${image.packageName}-${image.version}`,
    versionAlias: `${image.repository}:${image.version}`
  }));

test('builds, resumes, publishes and reads a configured app layout and repository path', () => {
  const { sourceSha, candidateSha } = prepare([admin], true);
  const handoff = JSON.parse(readFileSync(preparation, 'utf8'));
  write(
    preparation,
    JSON.stringify({
      ...handoff,
      apps: handoff.apps.map((app: typeof admin) => ({
        ...app,
        dockerfile: '/tmp/unsafe',
        repository: 'elsewhere.example/untrusted/repository',
        repositoryPath: 'untrusted/repository'
      }))
    })
  );
  const [expected] = expectedPublishedImages(candidateSha, [admin]);
  const { gitTag, versionAlias: _legacyAlias, ...staged } = expected;
  const repository = `${namespace}/${adminRepositoryPath}`;
  const image = { ...staged, repository, repositoryPath: adminRepositoryPath };
  const manifest = saveImageManifest(imageArgs(sourceSha), 'custom');
  expect(JSON.parse(readFileSync(manifest, 'utf8'))).toEqual({
    status: 'release',
    sourceSha,
    candidateSha,
    images: [image]
  });
  saveImageManifest(imageArgs(sourceSha), 'custom');
  expect(trace().filter((event) => event.startsWith('build '))).toEqual(['build admin']);
  expect(readdirSync(receipts)).toHaveLength(1);

  const forgedManifest = join(fixture, 'forged-images.json');
  write(
    forgedManifest,
    JSON.stringify({
      status: 'release',
      sourceSha,
      candidateSha,
      images: [{ ...image, repository: `${namespace}/untrusted/admin`, repositoryPath: 'untrusted/admin' }]
    })
  );
  const before = trace();
  expectFailedCli(publishArgs(sourceSha, forgedManifest), /must match its candidate image identity/i, 'custom');
  expect(trace()).toEqual(before);

  const published = run(publishArgs(sourceSha, manifest), 'custom');
  expect(published.status, published.stderr).toBe(0);
  const publicationPath = join(fixture, 'published.json');
  write(publicationPath, published.stdout);
  const expectedPublication = {
    status: 'completed',
    sourceSha,
    candidateSha,
    registryNamespace: namespace,
    images: [{ ...image, gitTag, versionAlias: `${repository}:${admin.version}` }]
  };
  expect(JSON.parse(published.stdout)).toEqual(expectedPublication);
  expect(readPublishedRelease(publicationPath)).toMatchObject({
    ...expectedPublication,
    images: [{ ...expectedPublication.images[0], imageReference: `${repository}@${image.digest}` }]
  });
  expect(git(`--git-dir=${remote}`, 'cat-file', '-p', `refs/tags/${gitTag}`)).toContain(
    `Image: ${repository}@${image.digest}`
  );
  const resumed = run(publishArgs(sourceSha, manifest), 'custom');
  expect(resumed.status, resumed.stderr).toBe(0);
  expect(resumed.stdout).toBe(published.stdout);
}, 20_000);

test.each([1, 2])(
  'publishes one ordered CLI result for %i apps after confirming Git and aliases',
  (count) => {
    const selected = apps.slice(0, count);
    const { sourceSha, candidateSha } = prepare(selected);
    const manifest = saveImageManifest(imageArgs(sourceSha));
    const before = snapshot();

    const published = run(publishArgs(sourceSha, manifest));

    expect(published.status, published.stderr).toBe(0);
    const images = expectedPublishedImages(candidateSha, selected);
    expect(JSON.parse(published.stdout)).toEqual({ status: 'completed', sourceSha, candidateSha, images });
    expect(published.stderr).toMatch(
      /Completed publication inputs[\s\S]*Completed Git publication[\s\S]*Completed image version aliases[\s\S]*Completed final published image verification/
    );
    expect(git(`--git-dir=${remote}`, 'rev-parse', 'refs/heads/main')).toBe(candidateSha);
    expect(snapshot()).toEqual({ ...before, remoteRefs: expect.any(String) });
    for (const { gitTag, repository, digest, packageName, version } of images) {
      expect(git(`--git-dir=${remote}`, 'rev-parse', `refs/tags/${gitTag}^{}`)).toBe(candidateSha);
      expect(git(`--git-dir=${remote}`, 'cat-file', '-p', `refs/tags/${gitTag}`)).toContain(
        `Image: ${repository}@${digest}`
      );
      expect(readFileSync(join(registry, `${packageName.split('/').at(-1)}:${version}`), 'utf8')).toBe(
        manifestFor(packageName, version)
      );
    }
  },
  20_000
);

test('withholds publication output on partial alias failure and resumes after main advances', () => {
  const { sourceSha, candidateSha } = prepare();
  const manifest = saveImageManifest(imageArgs(sourceSha));
  const args = publishArgs(sourceSha, manifest);
  const failed = run(args, 'fail-alias');
  expect(failed.status, failed.stderr).toBe(1);
  expect(failed.stdout).toBe('');
  expect(failed.stderr).toMatch(/during image version aliases[\s\S]*web:0\.0\.1/);
  expect(git(`--git-dir=${remote}`, 'rev-parse', 'refs/heads/main')).toBe(candidateSha);
  expect(existsSync(join(registry, 'api:0.0.1'))).toBe(true);
  expect(existsSync(join(registry, 'web:0.0.1'))).toBe(false);

  const advancedSha = git(
    'commit-tree',
    `${candidateSha}^{tree}`,
    '-p',
    candidateSha,
    '-m',
    'docs: update instructions'
  );
  git('push', '-q', 'origin', `${advancedSha}:refs/heads/main`);
  const before = snapshot();
  const traceBefore = trace().length;
  const resumed = run(args);
  expect(resumed.status, resumed.stderr).toBe(0);
  expect(JSON.parse(resumed.stdout)).toEqual({
    status: 'completed',
    sourceSha,
    candidateSha,
    images: expectedPublishedImages(candidateSha, apps)
  });
  expect(snapshot()).toEqual(before);
  expect(
    trace()
      .slice(traceBefore)
      .filter((line) => /^(build|alias) /.test(line))
  ).toEqual(['alias web']);
}, 20_000);

test('returns no-release publication without touching Git or the registry', () => {
  const { sourceSha } = prepare([]);
  const manifest = saveImageManifest(['--images', preparation, '--source-sha', sourceSha]);
  const before = snapshot();
  const published = run(['--publish', preparation, manifest, '--source-sha', sourceSha]);
  expect(published.status, published.stderr).toBe(0);
  expect(JSON.parse(published.stdout)).toEqual({ status: 'no-release', sourceSha });
  expect(published.stderr).toContain('No apps to release.');
  expect(snapshot()).toEqual(before);
  expect(trace()).toEqual([]);
});

const expectFailedCli = (args: string[], error: RegExp, mode?: string) => {
  const result = run(args, mode);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(error);
};

test.each([
  {
    change: 'an unrelated tracked file',
    path: 'pnpm-lock.yaml',
    edit: (file: string) => write(file, `${readFileSync(file, 'utf8')}# unrelated edit\n`)
  },
  {
    change: 'an unselected manifest with the same version',
    path: `${apps[1].directory}/package.json`,
    edit: (file: string) => {
      const manifest = JSON.parse(readFileSync(file, 'utf8'));
      write(file, JSON.stringify({ ...manifest, description: 'Updated service description' }));
    }
  },
  {
    change: 'a changed mode on the selected manifest',
    path: `${apps[0].directory}/package.json`,
    edit: (file: string) => chmodSync(file, 0o755)
  }
])('rejects a reconstructed candidate with $change before image or publication work', ({ path, edit }) => {
  const selected = apps.slice(0, 1);
  const original = prepare(selected);
  const { sourceSha } = original;
  const handoff = JSON.parse(readFileSync(preparation, 'utf8'));
  edit(join(cwd, path));
  git('-c', 'core.filemode=true', 'add', '--', path);
  git('commit', '-q', '--amend', '--no-edit');
  const candidateSha = git('rev-parse', 'HEAD');
  expect(candidateSha).not.toBe(original.candidateSha);
  expect(git('rev-list', '--parents', '-n1', candidateSha)).toBe(`${candidateSha} ${sourceSha}`);
  expect(git('status', '--porcelain=v1')).toBe('');
  write(preparation, JSON.stringify({ ...handoff, candidateSha }));
  const images = expectedImages(candidateSha, selected);
  const manifest = join(fixture, 'images.json');
  write(manifest, JSON.stringify({ status: 'release', sourceSha, candidateSha, images }));

  const [{ repository, digest }] = images;
  git('tag', '-a', handoff.gitTags[0], '-m', `Image: ${repository}@${digest}`, candidateSha);
  const expected = `Incomplete release evidence at ${candidateSha}. Unexpected change to ${JSON.stringify(path)}.`;
  const onboardingSha = git('rev-parse', `${sourceSha}^`);
  expect(() => readReleaseHistory({ cwd, sourceSha: candidateSha, onboardingSha })).toThrow(expected);

  const before = publicationSnapshot();
  for (const args of [imageArgs(sourceSha), publishArgs(sourceSha, manifest)]) {
    const result = run(args);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(expected);
  }
  expect(trace()).toEqual([]);
  expect(readdirSync(scratch)).toEqual([]);
  expect(publicationSnapshot()).toEqual(before);
});

test('rejects incompatible release flags and unselected ordinary branch or PR refs before publication', () => {
  const { sourceSha } = prepare(apps.slice(0, 1));
  const manifest = saveImageManifest(imageArgs(sourceSha));
  const args = publishArgs(sourceSha, manifest);
  const withoutRef = args.toSpliced(args.indexOf('--source-ref'), 2);
  const before = publicationSnapshot();
  const traceBefore = trace();

  expectFailedCli([...args, '--prepare'], /mutually exclusive/);
  expectFailedCli([...args, '--images', preparation], /mutually exclusive/);
  expectFailedCli([...args, '--builder', 'fixture-builder'], /--builder requires --images/);
  expectFailedCli([...args, '--onboarding-sha', sourceSha], /only supported for stable planning/);
  expectFailedCli([...args, manifest], /requires one verified image manifest/);
  expectFailedCli(args.toSpliced(2, 1), /requires one verified image manifest/);
  expectFailedCli(args.toSpliced(3, 2), /requires --source-sha/);
  for (const ref of ['refs/heads/ordinary', 'refs/pull/42/merge']) {
    expectFailedCli([...withoutRef, '--source-ref', ref], /stable releases require/i);
    expectFailedCli([...args, '--source-ref', ref], /conflicting values for --source-ref/i);
  }
  expect(publicationSnapshot()).toEqual(before);
  expect(trace()).toEqual(traceBefore);
}, 20_000);

test('binds all hotfix CLI stages on an explicitly selected branch to trusted runner inputs', () => {
  initializeWorkspace();
  write(join(cwd, 'dist/kept.txt'), 'ignored host output\n');
  const [app] = apps;
  const { packageName, directory, version: baseVersion } = app;
  const baseTag = `${packageName}-v${baseVersion}`;
  const branch = 'customer-recovery';
  const branchRef = `refs/heads/${branch}`;
  const targetVersion = '0.0.2';
  const version = `${targetVersion}-hotfix.1`;
  const gitTag = `${packageName}-${version}`;
  const [baseImage] = expectedImages('', [app]);
  const annotation = `Image: ${baseImage.repository}@${baseImage.digest}`;
  write(
    join(cwd, directory, 'package.json'),
    JSON.stringify({ name: packageName, version: baseVersion, private: true })
  );
  const baseSha = commit(`chore: release ${packageName}:v${baseVersion}`);
  git('tag', '-a', baseTag, '-m', annotation, baseSha);
  const baseTagRef = `refs/tags/${baseTag}`;
  const baseTagSha = git('rev-parse', baseTagRef);
  git('switch', '-qc', branch);
  write(join(cwd, directory, 'src/index.ts'), 'export const retries = 1;\n');
  const sourceSha = commit('fix: handle customer retry');
  git('init', '-q', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', 'origin', 'main', branch, baseTagRef);

  const contextPath = join(fixture, 'hotfix-context.json');
  const binding = { packageName, targetVersion, branchRef };
  const context = { baseTag, baseTagSha, activeBranches: [binding] };
  const selection = ['--source-ref', branchRef, '--hotfix-context', contextPath];
  const planArgs = ['--source-sha', sourceSha, ...selection];
  write(
    contextPath,
    JSON.stringify({ ...context, activeBranches: [binding, { ...binding, branchRef: 'refs/heads/other' }] })
  );
  expectFailedCli(planArgs, /only active branch/);
  expectFailedCli(['--prepare', '--source-sha', sourceSha, '--source-ref', branchRef], /provide --hotfix-context/);
  write(contextPath, JSON.stringify(context));
  const preview = run(planArgs);
  expect(preview.status, preview.stderr).toBe(0);
  const plan = JSON.parse(preview.stdout);
  expect(plan).toMatchObject({
    status: 'release',
    baseTag,
    baseTagSha,
    branchRef,
    sourceSha,
    version,
    gitTag,
    candidateSha: null
  });
  const prepared = run(['--prepare', ...planArgs]);
  expect(prepared.status, prepared.stderr).toBe(0);
  const candidateSha = git('rev-parse', 'HEAD');
  const preparationResult = JSON.parse(prepared.stdout);
  const hotfix = { ...plan, candidateSha };
  expect(preparationResult).toMatchObject({ sourceSha, candidateSha, hotfix, gitTags: [gitTag] });
  write(preparation, prepared.stdout);

  const image = imageArgs(sourceSha);
  expectFailedCli(image, /independent hotfix selection/, 'hotfix');
  expectFailedCli([...image, ...selection], /trusted hotfix selection and candidate/, 'hotfix');
  write(contextPath, JSON.stringify({ ...context, candidateSha }));
  const manifest = saveImageManifest([...image, ...selection], 'hotfix');
  const staged = JSON.parse(readFileSync(manifest, 'utf8'));
  expect(staged).toMatchObject({ sourceSha, candidateSha, hotfix });
  const stablePublish = publishArgs(sourceSha, manifest);
  const hotfixPublish = [...stablePublish.toSpliced(stablePublish.indexOf('--source-ref'), 2), ...selection];
  const traceBefore = trace();
  const remoteBefore = git(`--git-dir=${remote}`, 'show-ref');
  expectFailedCli(stablePublish, /independent hotfix selection/, 'hotfix');
  write(contextPath, JSON.stringify({ ...context, candidateSha: sourceSha }));
  expectFailedCli(hotfixPublish, /saved hotfix version.*conflicts/i, 'hotfix');
  write(contextPath, JSON.stringify({ ...context, candidateSha }));

  // Even two matching handoffs cannot replace the runner's pinned base tag object.
  git('tag', '-fa', baseTag, '-m', `Updated base annotation\n\n${annotation}`, baseSha);
  const changedHotfix = { ...hotfix, baseTagSha: git('rev-parse', baseTagRef) };
  write(preparation, JSON.stringify({ ...preparationResult, hotfix: changedHotfix }));
  write(manifest, JSON.stringify({ ...staged, hotfix: changedHotfix }));
  expectFailedCli(hotfixPublish, /must match the trusted tag object/, 'hotfix');
  expect(trace()).toEqual(traceBefore);
  expect(git(`--git-dir=${remote}`, 'show-ref')).toBe(remoteBefore);
  git('update-ref', baseTagRef, baseTagSha);
  write(preparation, prepared.stdout);
  write(manifest, JSON.stringify(staged));

  const ownersPath = join(fixture, 'hotfix-owners.json');
  const freshPublish = [...hotfixPublish, '--hotfix-owners', ownersPath];
  const reassigned = { ...binding, branchRef: 'refs/heads/other' };
  expectFailedCli(hotfixPublish, /fresh hotfix publication requires current protected ownership/i, 'hotfix');
  expectFailedCli(freshPublish, /ENOENT/, 'hotfix');
  write(ownersPath, JSON.stringify({ activeBranches: [{ packageName }] }));
  expectFailedCli(freshPublish, /current protected hotfix ownership requires activeBranches/i, 'hotfix');
  for (const activeBranches of [
    [reassigned],
    [binding, reassigned],
    [
      { ...binding, packageName: '@demo/web' },
      { ...binding, targetVersion: '0.0.3' }
    ]
  ]) {
    write(ownersPath, JSON.stringify({ activeBranches }));
    expectFailedCli(freshPublish, /only current active branch/, 'hotfix');
  }
  write(ownersPath, JSON.stringify({ activeBranches: [binding] }));
  const reassignmentPath = join(fixture, 'reassign-on-preflight.json');
  const reassignedPolicy = JSON.stringify({ activeBranches: [reassigned] });
  write(reassignmentPath, reassignedPolicy);
  expectFailedCli(freshPublish, /only current active branch/, 'hotfix');
  expect(readFileSync(ownersPath, 'utf8')).toBe(reassignedPolicy);
  rmSync(reassignmentPath);
  expect(git(`--git-dir=${remote}`, 'show-ref')).toBe(remoteBefore);
  expect(existsSync(join(registry, `api:${version}`))).toBe(false);

  write(ownersPath, JSON.stringify({ activeBranches: [binding] }));
  const tagRef = `refs/tags/${gitTag}`;
  const remoteGit = (...args: string[]) => git(`--git-dir=${remote}`, ...args);
  const alias = join(registry, `api:${version}`);
  expectFailedCli(freshPublish, /during image version aliases/, 'hotfix-fail-alias');
  expect(existsSync(alias)).toBe(false);
  expect(remoteGit('rev-parse', branchRef, 'refs/heads/main', `${tagRef}^{}`)).toBe(
    `${candidateSha}\n${baseSha}\n${candidateSha}`
  );
  const tagSha = remoteGit('rev-parse', `${tagRef}^{tag}`);
  const [publishedImage] = expectedPublishedImages(candidateSha, [{ ...app, version }]);
  expect(remoteGit('cat-file', 'tag', tagRef)).toContain(
    `Image: ${publishedImage.repository}@${publishedImage.digest}`
  );

  git('fetch', '-q', '--no-tags', 'origin', `${tagRef}:${tagRef}`);
  expect(git('rev-parse', branchRef)).toBe(sourceSha);
  expect(git('rev-parse', `${tagRef}^{tag}`)).toBe(tagSha);
  const tagsOnly = publicationSnapshot();
  const tagsOnlyTrace = trace();
  expectFailedCli(hotfixPublish, /must be on the selected first-parent history/, 'hotfix');
  expect(publicationSnapshot()).toEqual(tagsOnly);
  expect(trace()).toEqual(tagsOnlyTrace);

  git('fetch', '-q', '--atomic', '--tags', 'origin', `${branchRef}:${branchRef}`);
  expect(git('rev-parse', branchRef, `${tagRef}^{tag}`)).toBe(`${candidateSha}\n${tagSha}`);
  write(ownersPath, JSON.stringify({ activeBranches: [reassigned] }));
  const retryCheckout = snapshot();
  const gitTrace = join(fixture, 'retry.tools.log');
  const retryEnv = createFaultEnvironment(join(fixture, 'retry-bin'), gitTrace, 'hotfix-retry');
  retryEnv.REHEARSAL_REAL_PATH = [join(fixture, 'bin'), gitEnvironment.PATH].join(delimiter);
  const retryTraceBefore = trace().length;
  const retry = run(freshPublish, 'hotfix', retryEnv);
  expect(retry.status, retry.stderr).toBe(0);
  expect(JSON.parse(retry.stdout)).toEqual({
    status: 'completed',
    sourceSha,
    candidateSha,
    hotfix,
    images: [publishedImage]
  });
  expect(readFileSync(alias, 'utf8')).toBe(manifestFor(packageName, version));
  expect(snapshot()).toEqual(retryCheckout);
  expect(readFileSync(gitTrace, 'utf8').trim()).toBe(`tag api ${version}`);
  expect(
    trace()
      .slice(retryTraceBefore)
      .filter((line) => /^(build|alias) /.test(line))
  ).toEqual(['alias api']);

  write(contextPath, JSON.stringify(context));
  const noRelease = run(['--prepare', '--source-sha', candidateSha, ...selection]);
  expect(noRelease.status, noRelease.stderr).toBe(0);
  expect(JSON.parse(noRelease.stdout)).toMatchObject({ status: 'no-release', sourceSha: candidateSha });
  write(preparation, noRelease.stdout);
  const noReleaseImage = saveImageManifest(['--images', preparation, '--source-sha', candidateSha, ...selection]);
  const noReleasePublish = run(['--publish', preparation, noReleaseImage, '--source-sha', candidateSha, ...selection]);
  expect(noReleasePublish.status, noReleasePublish.stderr).toBe(0);
  expect(JSON.parse(noReleasePublish.stdout)).toEqual(JSON.parse(readFileSync(noReleaseImage, 'utf8')));
}, 30_000);

test.each([1, 2])('verifies publication inputs for %i selected apps using read-only receipts', async (count) => {
  const selected = apps.slice(0, count);
  const { preparationJson, imageJson, options, candidateSha } = setupPublicationInputs(selected);
  const before = publicationSnapshot();
  const traceBefore = trace().length;
  const { releaseCommitSubject, releaseCommitMessage, gitTags } = JSON.parse(preparationJson);
  chmodSync(receipts, 0o500);
  try {
    await expect(verifyPublicationInputs(preparationJson, imageJson, options)).resolves.toEqual({
      status: 'release',
      sourceSha: options.sourceSha,
      candidateSha,
      preparationDir: cwd,
      releaseCommitSubject,
      releaseCommitMessage,
      gitTags,
      images: expectedImages(candidateSha, selected)
    });
  } finally {
    chmodSync(receipts, 0o700);
  }
  expect(trace().slice(traceBefore)).toEqual(
    selected.map(({ packageName }) => `resolve ${packageName.split('/').at(-1)}`)
  );
  expect(publicationSnapshot()).toEqual(before);
});

test('verifies the first and second prepared hotfix images and rejects changes to their trusted selection', async () => {
  initializeWorkspace();
  const [app] = apps;
  const { packageName, directory, version: baseVersion } = app;
  const baseTag = `${packageName}-v${baseVersion}`;
  const branch = 'customer-recovery';
  const branchRef = `refs/heads/${branch}`;
  const targetVersion = '0.0.2';
  const priorHotfixTag = `${packageName}-${targetVersion}-hotfix.1`;
  const activeBranches = [{ packageName, targetVersion, branchRef }];
  const imageAnnotation = ({ repository, digest }: { repository: string; digest: string }) =>
    `Image: ${repository}@${digest}`;
  const [baseImage] = expectedImages('', [app]);
  write(
    join(cwd, directory, 'package.json'),
    JSON.stringify({ name: packageName, version: baseVersion, private: true })
  );
  const baseSha = commit(`chore: release ${packageName}:v${baseVersion}`);
  git('tag', '-a', baseTag, '-m', imageAnnotation(baseImage), baseSha);
  const baseTagSha = git('rev-parse', `refs/tags/${baseTag}`);
  const contextPath = join(fixture, 'hotfix-context.json');
  const readContext = (sourceSha: string, candidateSha?: string) => {
    write(contextPath, JSON.stringify({ baseTag, baseTagSha, activeBranches, candidateSha }));
    return readHotfixContext(contextPath, sourceSha, branchRef);
  };
  git('switch', '-qc', branch);
  vi.stubEnv('PATH', [join(fixture, 'bin'), gitEnvironment.PATH].join(delimiter));
  vi.stubEnv('RELEASE_FIXTURE', fixture);
  vi.stubEnv('RELEASE_FIXTURE_MODE', 'hotfix');
  vi.stubEnv('TMPDIR', scratch);

  for (const sequence of [1, 2]) {
    const version = `${targetVersion}-hotfix.${sequence}`;
    const gitTag = `${packageName}-${version}`;
    const subject = `fix: handle retry ${sequence}`;
    write(join(cwd, directory, 'src/index.ts'), `export const retries = ${sequence};\n`);
    const sourceSha = commit(subject);
    const context = readContext(sourceSha);
    const { plan } = inspectTrustedHotfix(cwd, context);
    if (plan.status !== 'release') throw new Error('Expected a hotfix release.');
    const preparationResult = await createReleaseCandidate({ cwd, plan, hotfix: context });
    const candidateSha = git('rev-parse', 'HEAD');
    const expected = { ...plan, candidateSha };
    const hotfix = readContext(sourceSha, candidateSha);
    const handoffOptions = { cwd, sourceSha, registryNamespace: namespace, receiptDirectory: receipts, hotfix };
    const releaseCommitMessage = `chore: release 1 app\n\n${packageName}:v${version}`;
    const selectedApp = { ...app, version };
    const images = expectedImages(candidateSha, [selectedApp]);
    const [image] = images;

    expect(preparationResult).toMatchObject({ sourceSha, candidateSha, hotfix: expected, gitTags: [gitTag] });
    expect(git('rev-list', '--parents', '-n1', candidateSha)).toBe(`${candidateSha} ${sourceSha}`);
    expect(git('show', '-s', '--format=%B', candidateSha)).toBe(releaseCommitMessage);
    expect(git('show', `${candidateSha}:${directory}/CHANGELOG.md`)).toContain(
      `## ${version}\n\n### Patch Changes\n\n- ${subject}`
    );
    expect(git('rev-parse', branchRef)).toBe(sourceSha);
    expect(git('rev-parse', 'refs/heads/main', `refs/tags/${baseTag}`)).toBe(`${baseSha}\n${baseTagSha}`);
    const refs = git('show-ref', '--head');
    const preparationJson = JSON.stringify(preparationResult);

    const staged = await createCandidateImageManifest(preparationJson, {
      ...handoffOptions,
      builder: 'fixture-builder'
    });
    expect(staged).toEqual({ status: 'release', sourceSha, candidateSha, hotfix: expected, images });
    const imageJson = JSON.stringify(staged);
    expect(readFileSync(join(registry, `api:${image.candidateTag}`), 'utf8')).toBe(manifestFor(packageName, version));
    await expect(verifyPublicationInputs(preparationJson, imageJson, handoffOptions)).resolves.toMatchObject({
      releaseCommitMessage,
      gitTags: [gitTag],
      hotfix: expected,
      ...(sequence === 2 && {
        priorHotfixTags: [{ name: priorHotfixTag, objectSha: git('rev-parse', `refs/tags/${priorHotfixTag}`) }]
      }),
      images
    });
    const traceBefore = trace();
    const withoutHotfix = JSON.stringify({ ...staged, hotfix: undefined });
    await expect(verifyPublicationInputs(preparationJson, withoutHotfix, handoffOptions)).rejects.toThrow(
      /hotfix selection/i
    );
    for (const change of [
      { baseTag: `${packageName}-v0.0.0` },
      { branchRef: 'refs/heads/another-branch' },
      { packageName: '@demo/web' },
      { version: `${targetVersion}-hotfix.9` },
      { candidateSha: sourceSha }
    ]) {
      const alteredHotfix = { ...expected, ...change };
      const alteredPreparation = JSON.stringify({ ...preparationResult, hotfix: alteredHotfix });
      const alteredImage = JSON.stringify({ ...staged, hotfix: alteredHotfix });
      await expect(verifyPublicationInputs(alteredPreparation, alteredImage, handoffOptions)).rejects.toThrow(
        /hotfix selection/i
      );
      await expect(verifyPublicationInputs(preparationJson, alteredImage, handoffOptions)).rejects.toThrow(
        /hotfix selection/i
      );
    }
    expect(trace()).toEqual(traceBefore);
    expect(git('show-ref', '--head')).toBe(refs);
    expect(readdirSync(scratch)).toEqual([]);

    // Prior publication is modeled only in this fixture's local refs.
    git('update-ref', branchRef, candidateSha, sourceSha);
    git('tag', '-a', gitTag, '-m', imageAnnotation(image), candidateSha);
    git('switch', '-q', branch);
  }
  expect(trace().filter((line) => line === 'build api')).toHaveLength(2);
  expect(readdirSync(receipts)).toHaveLength(2);

  const sourceSha = git('rev-parse', 'HEAD');
  const hotfix = readContext(sourceSha);
  const { plan } = inspectTrustedHotfix(cwd, hotfix);
  expect(plan.status).toBe('no-release');
  const noRelease = await createReleaseCandidate({ cwd, plan, hotfix });
  const options = { cwd, sourceSha, hotfix };
  const preparationJson = JSON.stringify(noRelease);
  const traceBefore = trace();
  const staged = await createCandidateImageManifest(preparationJson, options);
  expect(staged).toEqual({ status: 'no-release', sourceSha, hotfix: plan });
  await expect(verifyPublicationInputs(preparationJson, JSON.stringify(staged), options)).resolves.toEqual(staged);
  const withoutHotfix = JSON.stringify({ status: 'no-release', sourceSha });
  await expect(verifyPublicationInputs(preparationJson, withoutHotfix, options)).rejects.toThrow(
    /no-release image manifest/i
  );
  const extraApps = JSON.stringify({ ...noRelease, apps: [{ packageName, proposedVersion: null }] });
  await expect(createCandidateImageManifest(extraApps, options)).rejects.toThrow(/no-release.*metadata/i);
  expect(trace()).toEqual(traceBefore);
}, 20_000);

test('rejects publication inputs with mismatched SHAs or ordered image identities before resolving any tag', async () => {
  const { preparationJson, imageJson, options, candidateSha } = setupPublicationInputs();
  const before = publicationSnapshot();
  const traceBefore = trace();
  const images = expectedImages(candidateSha, apps);
  const manifest = { status: 'release', sourceSha: options.sourceSha, candidateSha, images };
  const [first, second] = images;

  await expect(
    verifyPublicationInputs(preparationJson, imageJson, { ...options, sourceSha: candidateSha })
  ).rejects.toThrow(/selected source/i);
  await expect(
    verifyPublicationInputs(preparationJson, imageJson, { ...options, registryNamespace: 'registry.example/other' })
  ).rejects.toThrow(/candidate image identity/i);
  const preparationResult = JSON.parse(preparationJson);
  await expect(
    verifyPublicationInputs(
      JSON.stringify({ ...preparationResult, gitTags: [...preparationResult.gitTags].reverse() }),
      imageJson,
      options
    )
  ).rejects.toThrow(/ordered Git tags/i);
  await expect(verifyPublicationInputs(preparationJson, '{', options)).rejects.toThrow(/invalid.*JSON/i);

  for (const [altered, error] of [
    [{ ...manifest, sourceSha: candidateSha }, /source SHA/i],
    [{ ...manifest, candidateSha: options.sourceSha }, /candidate SHA/i],
    [{ ...manifest, images: [first] }, /every candidate app/i],
    [{ ...manifest, images: [first, first] }, /demo\/web.*identity/i],
    [{ ...manifest, images: [second, first] }, /demo\/api.*identity/i],
    [{ ...manifest, images: [first, { ...second, repository: 'registry.example/other/web' }] }, /identity/i],
    [{ ...manifest, images: [first, { ...second, candidateTag: 'latest' }] }, /identity/i],
    [{ ...manifest, images: [first, { ...second, digest: 'sha256:invalid' }] }, /valid digest/i]
  ] as const) {
    await expect(verifyPublicationInputs(preparationJson, JSON.stringify(altered), options)).rejects.toThrow(error);
  }
  expect(trace()).toEqual(traceBefore);
  expect(publicationSnapshot()).toEqual(before);
});

test('fails publication inputs when the last manifest digest, receipt or registry tag disagrees', async () => {
  const { preparationJson, imageJson, options, candidateSha } = setupPublicationInputs();
  const images = expectedImages(candidateSha, apps);
  const [first, second] = images;
  const lastReference = `${second.repository}:${second.candidateTag}`;
  const receiptKey = createHash('sha256').update(lastReference).digest('hex');
  const receipt = join(receipts, `${receiptKey}.json`);
  const verify = async (json: string, error: RegExp, receiptDirectory = receipts) => {
    const before = publicationSnapshot();
    const traceBefore = trace().length;
    await expect(verifyPublicationInputs(preparationJson, json, { ...options, receiptDirectory })).rejects.toThrow(
      error
    );
    expect(publicationSnapshot()).toEqual(before);
    return trace().slice(traceBefore);
  };

  const tampered = {
    status: 'release',
    sourceSha: options.sourceSha,
    candidateSha,
    images: [first, { ...second, digest: first.digest }]
  };
  await expect(verify(JSON.stringify(tampered), /demo\/web.*expected manifest digest/i)).resolves.toEqual([
    'resolve api',
    'resolve web'
  ]);
  const tagContents = readFileSync(join(registry, 'web'), 'utf8');
  write(join(registry, 'web'), 'a different current top-level manifest');
  await expect(verify(imageJson, /demo\/web.*verification resolved digest/i)).resolves.toEqual([
    'resolve api',
    'resolve web'
  ]);
  write(join(registry, 'web'), tagContents);

  const alias = join(fixture, 'untrusted-receipts');
  symlinkSync(join(cwd, 'dist'), alias, 'dir');
  await expect(verify(imageJson, /receipt directory.*outside/i, alias)).resolves.toEqual([]);
  rmSync(receipt);
  await expect(verify(imageJson, /demo\/web.*no trusted build receipt/i)).resolves.toEqual(['resolve api']);
});

test('retains the first receipt after the second build fails and only builds the missing image on retry', () => {
  const { sourceSha, candidateSha } = prepare();
  const before = snapshot();
  const args = imageArgs(sourceSha);
  const failed = run(args, 'fail-second');
  expect(failed.status, failed.stderr).toBe(1);
  expect(failed.stdout).toBe('');
  expect(failed.stderr).toContain(`${namespace}/demo/web:candidate-${candidateSha}`);
  expect(readdirSync(receipts)).toHaveLength(1);
  expect(readdirSync(scratch)).toEqual([]);
  expect(snapshot()).toEqual(before);

  const retry = run(args);
  expect(retry.status, retry.stderr).toBe(0);
  expect(JSON.parse(retry.stdout).images).toEqual(expectedImages(candidateSha, apps));
  expect(trace().filter((line) => line.startsWith('build '))).toEqual(['build api', 'build web', 'build web']);
  expect(trace().filter((line) => line.startsWith('tag '))).toEqual(['tag api', 'tag web']);
  expect(trace().slice(-2)).toEqual(['resolve api', 'resolve web']);
  expect(readdirSync(scratch)).toEqual([]);
  expect(snapshot()).toEqual(before);
});

test('publishes from the saved receipt on retry when the previous tag write left it absent', () => {
  const { sourceSha, candidateSha } = prepare(apps.slice(0, 1));
  const before = snapshot();
  const args = imageArgs(sourceSha);
  const failed = run(args, 'fail-tag');
  expect(failed.status).toBe(1);
  expect(failed.stdout).toBe('');
  expect(readdirSync(receipts)).toHaveLength(1);
  expect(existsSync(join(registry, 'api'))).toBe(false);
  expect(snapshot()).toEqual(before);

  const retry = run(args);
  expect(retry.status, retry.stderr).toBe(0);
  expect(JSON.parse(retry.stdout).images).toEqual(expectedImages(candidateSha, apps.slice(0, 1)));
  expect(trace().filter((line) => line.startsWith('build '))).toEqual(['build api']);
  expect(trace().filter((line) => line.startsWith('tag '))).toEqual(['tag api', 'tag api']);
  expect(snapshot()).toEqual(before);
});

test('withholds JSON when a previously verified tag changes during publication of a later app', () => {
  const { sourceSha, candidateSha } = prepare();
  const before = snapshot();
  const result = run(imageArgs(sourceSha), 'move-first');
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(`${namespace}/demo/api:candidate-${candidateSha}`);
  expect(result.stderr).toContain('digest');
  expect(trace().filter((line) => line.startsWith('tag '))).toEqual(['tag api', 'tag web']);
  expect(readdirSync(receipts)).toHaveLength(2);
  expect(snapshot()).toEqual(before);
});

test.each(['existing', 'lookup-error'])('rejects an unproven or inconclusive tag (%s) before any build', (mode) => {
  const { sourceSha, candidateSha } = prepare(apps.slice(0, 1));
  const before = snapshot();
  if (mode === 'existing') write(join(registry, 'api'), manifestFor('@demo/api', '0.0.1'));
  const result = run(imageArgs(sourceSha), mode);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(`${namespace}/demo/api:candidate-${candidateSha}`);
  expect(trace()).toEqual(['resolve api']);
  expect(readdirSync(receipts)).toEqual([]);
  expect(snapshot()).toEqual(before);
});

test('rejects a receipt directory inside the checkout even when Git ignores it', () => {
  const { sourceSha } = prepare(apps.slice(0, 1));
  const before = snapshot();
  const alias = join(fixture, 'receipt-link');
  symlinkSync(join(cwd, 'dist'), alias, 'dir');
  const result = run(imageArgs(sourceSha, alias));
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(/receipt directory.*outside/i);
  expect(trace()).toEqual([]);
  expect(snapshot()).toEqual(before);
});

test('consumes actual no-release publication inputs without a candidate checkout, Docker, registry or receipts', async () => {
  const { sourceSha } = prepare([]);
  const before = snapshot();
  const result = run(['--images', preparation, '--source-sha', sourceSha]);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ status: 'no-release', sourceSha });
  const options = { cwd: join(fixture, 'absent'), sourceSha };
  const preparationJson = readFileSync(preparation, 'utf8');
  await expect(verifyPublicationInputs(preparationJson, result.stdout, options)).resolves.toEqual({
    status: 'no-release',
    sourceSha
  });
  await expect(
    verifyPublicationInputs(
      preparationJson,
      JSON.stringify({ status: 'no-release', sourceSha: 'a'.repeat(40) }),
      options
    )
  ).rejects.toThrow(/selected source SHA/i);
  await expect(
    verifyPublicationInputs(preparationJson, JSON.stringify({ status: 'release', sourceSha, images: [] }), options)
  ).rejects.toThrow(/no-release image manifest/i);
  for (const candidate of [{ candidateSha: sourceSha }, { preparationDir: cwd }]) {
    const altered = JSON.stringify({ ...JSON.parse(preparationJson), ...candidate });
    await expect(verifyPublicationInputs(altered, result.stdout, options)).rejects.toThrow(/no-release.*metadata/i);
  }
  expect(trace()).toEqual([]);
  expect(snapshot()).toEqual(before);
});
