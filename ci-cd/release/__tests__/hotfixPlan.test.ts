import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { createHotfixReleasePlan } from '../plan.ts';

const packageName = '@sample/frontend';
const otherApp = '@sample/worker';
const manifestPath = 'apps/frontend/package.json';
const otherManifestPath = 'apps/worker/package.json';
const baseVersion = '1.4.2';
const targetVersion = '1.4.3';
const canonicalTag = `${packageName}-${baseVersion}`;
const legacyTag = `${packageName}-v${baseVersion}`;
const branchRef = 'refs/heads/maintenance/blue-team';
const competingRef = 'refs/heads/customer-recovery';
const image = `Image: registry.example.test/team/frontend@sha256:${'b'.repeat(64)}`;
const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

let cwd: string;
let initialSha: string;

const git = (...args: string[]) =>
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
      '-c',
      'tag.gpgsign=false',
      ...args
    ],
    { cwd, encoding: 'utf8', env: gitEnvironment, stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();

const write = (path: string, contents: string) => {
  const file = join(cwd, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
};

const manifest = (path: string, name: string, version: string) => write(path, JSON.stringify({ name, version }));

const commit = (message: string) => {
  git('add', '.');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};

const annotate = (tag: string, sha: string, message = image) => git('tag', '-a', tag, '-m', message, sha);

const release = (message = `chore: release 1 app\n\n${packageName}:v${baseVersion}`) => {
  manifest(manifestPath, packageName, baseVersion);
  return commit(message);
};

const sourceOn = (ref: string, baseSha: string) => {
  git('switch', '-qC', ref.slice('refs/heads/'.length), baseSha);
  write('apps/frontend/index.ts', `// Fix on ${ref}\n`);
  return commit('fix: handle empty results');
};

const binding = { packageName, targetVersion, branchRef };

const planFrom = (sourceSha: string, baseTag = canonicalTag, selectedRef = branchRef, activeBranches = [binding]) =>
  createHotfixReleasePlan({ cwd, selection: { baseTag, branchRef: selectedRef, sourceSha }, activeBranches });

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'hotfix-plan-'));
  git('init', '-q', '-b', 'main');
  manifest(manifestPath, packageName, '1.4.1');
  manifest(otherManifestPath, otherApp, '2.0.0');
  initialSha = commit('chore: add deployable apps');
});

afterEach(() => rmSync(cwd, { recursive: true, force: true }));

test.each([canonicalTag, legacyTag])('plans one app from the published stable tag %s on an ordinary branch', (tag) => {
  manifest(otherManifestPath, otherApp, '2.1.0');
  const entries = `${packageName}:v${baseVersion}, ${otherApp}:v2.1.0`;
  const baseSha = release(
    tag === legacyTag ? `chore: release ${entries}` : `chore: release 2 apps\n\n${entries.replace(', ', '\n')}`
  );
  annotate(tag, baseSha);
  annotate(`${otherApp}-2.1.0`, baseSha);
  const sourceSha = sourceOn(branchRef, baseSha);
  // A tag with the branch's short name must not be used to resolve the selected ref.
  git('tag', branchRef.slice('refs/heads/'.length), initialSha);
  git('switch', '-q', 'main');
  const refs = git('show-ref');

  expect(
    planFrom(sourceSha, tag, branchRef, [
      { ...binding, branchRef: competingRef, targetVersion: '1.4.4' },
      { ...binding, branchRef: competingRef, packageName: otherApp },
      binding
    ])
  ).toEqual({
    packageName,
    baseTag: tag,
    baseTagSha: git('rev-parse', `refs/tags/${tag}`),
    baseSha,
    baseVersion,
    branchRef,
    sourceSha,
    targetVersion
  });
  expect(git('show-ref')).toBe(refs);
  expect(git('symbolic-ref', 'HEAD')).toBe('refs/heads/main');
});

test('verifies a newly cut branch at the base before fixes are added', () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  git('update-ref', branchRef, baseSha);

  expect(planFrom(baseSha)).toMatchObject({ baseSha, sourceSha: baseSha, branchRef, targetVersion });
});

test('requires the exact selected tag even when the other spelling exists', () => {
  const baseSha = release();
  annotate(legacyTag, baseSha);
  const sourceSha = sourceOn(branchRef, baseSha);

  expect(() => planFrom(sourceSha)).toThrow(`Missing hotfix base tag refs/tags/${canonicalTag}`);
});

test.each([false, true])('rejects both base spellings with a distinct release commit: %s', (distinct) => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  if (distinct) git('switch', '-qc', 'elsewhere', initialSha);
  const alternate = distinct ? release(`chore: release ${packageName}:v${baseVersion}`) : baseSha;
  annotate(legacyTag, alternate);
  const sourceSha = sourceOn(branchRef, baseSha);

  expect(() => planFrom(sourceSha)).toThrow('Ambiguous hotfix base tags');
  expect(() => planFrom(sourceSha, legacyTag)).toThrow('Ambiguous hotfix base tags');
});

test('rejects a hotfix tag as the stable base', () => {
  const baseSha = release();
  const hotfix = `${packageName}-${targetVersion}-hotfix.1`;
  annotate(hotfix, baseSha);

  expect(() => planFrom(sourceOn(branchRef, baseSha), hotfix)).toThrow('must name a stable app version');
});

test.each(['lightweight', 'nested', 'symbolic'] as const)('rejects a %s base tag', (kind) => {
  const baseSha = release();
  if (kind === 'lightweight') {
    git('tag', canonicalTag, baseSha);
  } else if (kind === 'nested') {
    annotate('outer', baseSha);
    annotate(canonicalTag, git('rev-parse', 'refs/tags/outer'));
  } else {
    annotate(canonicalTag, baseSha);
    git('update-ref', 'refs/tags/alias-target', git('rev-parse', `refs/tags/${canonicalTag}`));
    git('tag', '-d', canonicalTag);
    git('symbolic-ref', `refs/tags/${canonicalTag}`, 'refs/tags/alias-target');
  }

  expect(() => planFrom(sourceOn(branchRef, baseSha))).toThrow('must be annotated and point directly');
});

test('rejects a base ref whose annotated object has a different embedded tag name', () => {
  const baseSha = release();
  annotate('other-tag', baseSha);
  git('update-ref', `refs/tags/${canonicalTag}`, git('rev-parse', 'refs/tags/other-tag'));

  expect(() => planFrom(sourceOn(branchRef, baseSha))).toThrow("must match its annotated tag object's name");
});

test('requires image evidence on the selected base', () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha, 'No digest');

  expect(() => planFrom(sourceOn(branchRef, baseSha))).toThrow('must contain one Image:');
});

test('rejects a base tag inconsistent with the declared release version', () => {
  const baseSha = release(`chore: release 1 app\n\n${packageName}:v1.4.9`);
  annotate(canonicalTag, baseSha);

  expect(() => planFrom(sourceOn(branchRef, baseSha))).toThrow('Unexpected release tag');
});

test('requires the other app evidence on a multi-app base commit', () => {
  manifest(otherManifestPath, otherApp, '2.1.0');
  const baseSha = release(`chore: release 2 apps\n\n${packageName}:v${baseVersion}\n${otherApp}:v2.1.0`);
  annotate(canonicalTag, baseSha);

  expect(() => planFrom(sourceOn(branchRef, baseSha))).toThrow(`Missing release tags ${otherApp}-2.1.0`);
});

test('rejects a stable base commit that includes code changes', () => {
  write('apps/frontend/index.ts', '// Code mixed into the release\n');
  const baseSha = release();
  annotate(canonicalTag, baseSha);

  expect(() => planFrom(sourceOn(branchRef, baseSha))).toThrow('Unexpected change to "apps/frontend/index.ts"');
});

test('requires the selected source SHA to be the exact branch tip', () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  const sourceSha = sourceOn(branchRef, baseSha);

  expect(() => planFrom(baseSha)).toThrow(`must match the tip of ${branchRef} at ${sourceSha}`);
  expect(() => planFrom('HEAD')).toThrow('Provide a full commit SHA for source');
});

test('requires an exact full branch ref and reserves the stable branch', () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  git('update-ref', `${branchRef}/nested`, baseSha);
  git('symbolic-ref', competingRef, 'refs/heads/main');

  expect(() => planFrom(baseSha, canonicalTag, 'maintenance/blue-team')).toThrow('Provide a full branch ref');
  expect(() => planFrom(baseSha, canonicalTag, 'refs/heads/main')).toThrow('requires a separate branch from main');
  expect(() => planFrom(baseSha, canonicalTag, competingRef)).toThrow('must be a direct branch ref');
  expect(() => planFrom(baseSha)).toThrow(`Missing hotfix branch ${branchRef}`);
});

test('rejects divergence including when the base is reachable only through a merge parent', () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  const sourceSha = sourceOn(branchRef, initialSha);
  expect(() => planFrom(sourceSha)).toThrow("absent from the source's first-parent history");

  git('merge', '--no-ff', '-m', 'merge: include stable release', 'refs/heads/main');
  const mergeSha = git('rev-parse', 'HEAD');
  expect(git('rev-parse', `${mergeSha}^2`)).toBe(baseSha);
  expect(() => planFrom(mergeSha)).toThrow("absent from the source's first-parent history");
});

test('rejects a different branch at the same tip and conflicting trusted branch bindings', () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  const sourceSha = sourceOn(branchRef, baseSha);
  git('update-ref', competingRef, sourceSha);
  const competingBinding = { ...binding, branchRef: competingRef };

  expect(() => planFrom(sourceSha, canonicalTag, competingRef)).toThrow('only active branch');
  expect(() => planFrom(sourceSha, canonicalTag, branchRef, [binding, competingBinding])).toThrow('only active branch');
  expect(() => planFrom(sourceSha, canonicalTag, branchRef, [])).toThrow('only active branch');

  const competingSha = sourceOn(competingRef, baseSha);
  expect(() => planFrom(competingSha, canonicalTag, competingRef)).toThrow('only active branch');
});

test.each(['removed', 'renamed'] as const)('rejects when the app is %s on the selected branch', (change) => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  sourceOn(branchRef, baseSha);
  if (change === 'removed') git('rm', manifestPath);
  else manifest(manifestPath, '@sample/renamed-frontend', baseVersion);
  const sourceSha = commit(`chore: ${change} app package`);

  expect(() => planFrom(sourceSha)).toThrow(`has no deployable app manifest for ${packageName}`);
});

test('verifies source app identity with existing prerelease manifests', () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  sourceOn(branchRef, baseSha);
  manifest(manifestPath, packageName, `${targetVersion}-hotfix.1`);
  const firstRelease = commit(`chore: release 1 app\n\n${packageName}:v${targetVersion}-hotfix.1`);
  annotate(`${packageName}-${targetVersion}-hotfix.1`, firstRelease);
  manifest(otherManifestPath, otherApp, '2.1.0-preview.0');
  const sourceSha = commit('fix: update the app checkout');

  expect(planFrom(sourceSha)).toMatchObject({ baseSha, sourceSha, packageName, targetVersion });
});
