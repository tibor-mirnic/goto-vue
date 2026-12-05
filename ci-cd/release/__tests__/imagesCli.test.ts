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

import { createHotfixReleasePlan } from '../hotfixPlan.ts';
import { createCandidateImageManifest } from '../imageStage.ts';
import { createReleaseCandidate } from '../preparation.ts';
import { verifyPublicationInputs } from '../publicationInputs.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const namespace = 'registry.example/team';
const apps = [
  { packageName: '@demo/api', directory: 'apps/service', version: '0.0.1' },
  { packageName: '@demo/web', directory: 'apps/frontend', version: '0.0.1' }
];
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

const run = (args: string[], mode = '') =>
  spawnSync(join(root, 'node_modules/.bin/vpx'), ['--silent', join(root, 'ci-cd/release.ts'), ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...gitEnvironment,
      PATH: [join(fixture, 'bin'), gitEnvironment.PATH].join(delimiter),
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

const initializeWorkspace = () => {
  write(join(cwd, 'package.json'), JSON.stringify({ name: 'sample-workspace', private: true }));
  write(join(cwd, 'pnpm-workspace.yaml'), 'packages: [apps/*]\n');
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
  for (const { packageName, directory } of apps) {
    write(join(cwd, directory, 'package.json'), JSON.stringify({ name: packageName, version: '0.0.0', private: true }));
    write(join(cwd, directory, 'Dockerfile'), 'FROM scratch\n');
  }
  const onboardingSha = commit('build: configure the fixture workspace');
  for (const dependency of ['@changesets/cli', 'vite-plus']) {
    const target = join(cwd, 'node_modules', dependency);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(root, 'node_modules', dependency), target, 'dir');
  }
  return onboardingSha;
};

const prepare = (selected = apps) => {
  const onboardingSha = initializeWorkspace();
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
const tagState = (name, tag) => state(mode === 'hotfix' ? name + ':' + tag : name);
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
  assert.equal(arg('--output'), 'type=image,name=registry.example/team/' + manifest.name.slice(1)
    + ',push=true,push-by-digest=true,store=false');
  const body = JSON.stringify({ name: manifest.name, version: manifest.version });
  const digest = 'sha256:' + createHash('sha256').update(body).digest('hex');
  writeFileSync(state(digest), body);
  writeFileSync(state(shortName + '-repository'), '');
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
  log('tag', name);
  assert.match(tag, /^candidate-[a-f0-9]{40}$/);
  const digest = reference.split('@')[1];
  const body = readFileSync(state(digest));
  if (mode === 'fail-tag') process.exit(2);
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
if (existsSync(tagState(name, candidate))) {
  process.stdout.write(readFileSync(tagState(name, candidate)));
} else {
  const endpoint = 'https://registry.example/v2/team/demo/' + name + '/manifests/' + candidate;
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
    const selection = { baseTag, branchRef, sourceSha };
    const plan = createHotfixReleasePlan({ cwd, selection, activeBranches });
    if (plan.status !== 'release') throw new Error('Expected a hotfix release.');
    const preparationResult = await createReleaseCandidate({ cwd, plan, hotfix: { selection, activeBranches } });
    const candidateSha = git('rev-parse', 'HEAD');
    const expected = { ...plan, candidateSha };
    const hotfix = { expected, activeBranches };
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
  const selection = { baseTag, branchRef, sourceSha };
  const plan = createHotfixReleasePlan({ cwd, selection, activeBranches });
  expect(plan.status).toBe('no-release');
  const noRelease = await createReleaseCandidate({ cwd, plan, hotfix: { selection, activeBranches } });
  const options = { cwd, sourceSha, hotfix: { expected: plan, activeBranches } };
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
