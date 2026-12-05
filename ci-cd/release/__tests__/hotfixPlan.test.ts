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

const planFrom = (
  sourceSha: string,
  baseTag = canonicalTag,
  selectedRef = branchRef,
  activeBranches = [binding],
  savedAttempt?: Parameters<typeof createHotfixReleasePlan>[0]['savedAttempt']
) =>
  createHotfixReleasePlan({
    cwd,
    selection: { baseTag, branchRef: selectedRef, sourceSha },
    activeBranches,
    savedAttempt
  });

const startHotfix = () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  return sourceOn(branchRef, baseSha);
};

const hotfixVersion = (counter: number) => `${targetVersion}-hotfix.${counter}`;

const hotfixCandidate = (version: string) => {
  manifest(manifestPath, packageName, version);
  return commit(`chore: release 1 app\n\n${packageName}:v${version}`);
};

const fix = (description: string) => {
  write('apps/frontend/index.ts', `// ${description}\n`);
  return commit(`fix: ${description}`);
};

test('allocates the first version and advances after verified publication', () => {
  const sourceSha = startHotfix();
  const firstVersion = hotfixVersion(1);
  const gitTag = `${packageName}-${firstVersion}`;
  expect(planFrom(sourceSha)).toMatchObject({ status: 'release', version: firstVersion, gitTag, candidateSha: null });

  const candidateSha = hotfixCandidate(firstVersion);
  annotate(gitTag, candidateSha);
  expect(planFrom(candidateSha)).toMatchObject({ status: 'no-release', version: null });
  expect(planFrom(fix('support empty responses'))).toMatchObject({ status: 'release', version: hotfixVersion(2) });
});

test('keeps the same saved candidate and version before and after publication and a branch advance', () => {
  const sourceSha = startHotfix();
  const plan = planFrom(sourceSha);
  const version = hotfixVersion(1);
  const candidateSha = hotfixCandidate(version);
  const savedAttempt = { ...plan, version, candidateSha };
  const retry = () => planFrom(sourceSha, canonicalTag, branchRef, [binding], savedAttempt);
  git('update-ref', branchRef, sourceSha, candidateSha);
  expect(retry()).toMatchObject({ status: 'release', version, candidateSha });

  git('update-ref', branchRef, candidateSha, sourceSha);
  annotate(`${packageName}-${version}`, candidateSha);
  expect(retry()).toMatchObject({ status: 'release', version, candidateSha });

  fix('handle missing labels');
  expect(retry()).toMatchObject({ status: 'release', version, candidateSha });
});

test('requires unreleased image impact for the selected app before assigning a version', () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  git('switch', '-qC', branchRef.slice('refs/heads/'.length), baseSha);
  write('apps/worker/index.ts', '// Alter the unrelated worker\n');
  write('apps/frontend/README.md', 'Frontend documentation\n');
  const unrelatedSha = commit('fix: update worker and documentation');

  expect(planFrom(unrelatedSha)).toMatchObject({ status: 'no-release', version: null });
  expect(planFrom(fix('update frontend rendering'))).toMatchObject({ status: 'release', version: hotfixVersion(1) });
});

test('checks that every published hotfix follows a source change affecting the selected app', () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  git('switch', '-qC', branchRef.slice('refs/heads/'.length), baseSha);
  write('apps/frontend/README.md', 'Frontend documentation\n');
  commit('docs: describe frontend');
  const version = hotfixVersion(1);
  annotate(`${packageName}-${version}`, hotfixCandidate(version));
  const sourceSha = fix('handle empty results');

  expect(() => planFrom(sourceSha)).toThrow('requires unreleased image impact for the selected app');
});

test('rejects an untagged hotfix commit even when later changes restore the expected manifest version', () => {
  startHotfix();
  const candidateSha = hotfixCandidate(hotfixVersion(1));
  manifest(manifestPath, packageName, baseVersion);
  const sourceSha = commit('fix: restore the previous manifest version');

  expect(() => planFrom(sourceSha)).toThrow(`Hotfix release commit ${candidateSha} has no verified tag`);
});

test('allocates the tenth hotfix from nine verified publications in history order', () => {
  startHotfix();
  for (let counter = 1; counter <= 9; counter++) {
    if (counter > 1) fix(`handle example ${counter}`);
    const version = hotfixVersion(counter);
    annotate(`${packageName}-${version}`, hotfixCandidate(version));
  }

  expect(planFrom(fix('handle another case'))).toMatchObject({
    status: 'release',
    version: hotfixVersion(10),
    gitTag: `${packageName}-${hotfixVersion(10)}`
  });
});

test('scopes allocation to tags for the selected app and target', () => {
  const sourceSha = startHotfix();
  git('tag', `${otherApp}-${hotfixVersion(1)}`, initialSha);
  git('tag', `${packageName}-1.4.4-hotfix.1`, initialSha);
  git('tag', `${packageName}-${hotfixVersion(1)}-2.0.0`, initialSha);
  git('tag', `${packageName}-${hotfixVersion(1)}-2.0.1-hotfix.1`, initialSha);

  expect(planFrom(sourceSha)).toMatchObject({ status: 'release', version: hotfixVersion(1) });
});

test('scopes impact to an unscoped app with a name inherited by plain objects', () => {
  const name = 'constructor';
  manifest(manifestPath, name, '1.4.1');
  commit('chore: rename frontend package');
  manifest(manifestPath, name, baseVersion);
  const baseSha = commit(`chore: release 1 app\n\n${name}:v${baseVersion}`);
  const tag = `${name}-${baseVersion}`;
  annotate(tag, baseSha);
  git('switch', '-qC', branchRef.slice('refs/heads/'.length), baseSha);
  write('apps/frontend/README.md', 'Frontend documentation\n');
  const sourceSha = commit('docs: describe frontend');
  const branches = [{ ...binding, packageName: name }];

  expect(planFrom(sourceSha, tag, branchRef, branches)).toMatchObject({ status: 'no-release' });
  expect(planFrom(fix('handle empty results'), tag, branchRef, branches)).toMatchObject({
    status: 'release',
    version: hotfixVersion(1)
  });
});

test.each(['0', '01', '1.2', '9007199254740992', 'x'])('rejects a related hotfix tag with counter %s', (counter) => {
  const sourceSha = startHotfix();
  const tag = `${packageName}-${targetVersion}-hotfix.${counter}`;
  annotate(tag, sourceSha);

  expect(() => planFrom(sourceSha)).toThrow(`Invalid hotfix tag ${tag}`);
});

test('rejects a legacy-style alias in the hotfix tag namespace', () => {
  const sourceSha = startHotfix();
  const tag = `${packageName}-v${hotfixVersion(1)}`;
  annotate(tag, sourceSha);

  expect(() => planFrom(sourceSha)).toThrow(`Invalid hotfix tag ${tag}`);
});

test.each([false, true])('rejects a divergent hotfix tag, including if merged as a second parent: %s', (merged) => {
  const sourceSha = startHotfix();
  sourceOn(competingRef, sourceSha);
  const version = hotfixVersion(1);
  const tag = `${packageName}-${version}`;
  annotate(tag, hotfixCandidate(version));
  git('switch', '-q', branchRef.slice('refs/heads/'.length));
  if (merged) git('merge', '--no-ff', '-m', 'merge: integrate other branch', competingRef);

  expect(() => planFrom(git('rev-parse', 'HEAD'))).toThrow(
    `Hotfix tag ${tag} must be on the selected first-parent history`
  );
});

test('requires the published counter to follow the previous verified release', () => {
  startHotfix();
  const first = hotfixVersion(1);
  annotate(`${packageName}-${first}`, hotfixCandidate(first));
  fix('handle serial requests');
  const third = hotfixVersion(3);
  const thirdCandidate = hotfixCandidate(third);
  annotate(`${packageName}-${third}`, thirdCandidate);

  expect(() => planFrom(thirdCandidate)).toThrow(`Expected ${packageName}-${hotfixVersion(2)}`);
});

test('requires complete evidence for each published candidate', () => {
  startHotfix();
  const version = hotfixVersion(1);
  const candidateSha = hotfixCandidate(version);
  const tag = `${packageName}-${version}`;
  git('tag', tag, candidateSha);
  expect(() => planFrom(candidateSha)).toThrow('must be annotated and point directly');

  git('tag', '-d', tag);
  annotate(tag, candidateSha, 'Missing image identifier');
  expect(() => planFrom(candidateSha)).toThrow('must contain one Image:');

  git('tag', '-d', tag);
  annotate(tag, candidateSha, image.replace('registry.example.test', 'registry.example.test:65536'));
  expect(() => planFrom(candidateSha)).toThrow('must contain one Image:');
});

test('rejects a hotfix release whose candidate includes a source edit', () => {
  startHotfix();
  write('apps/frontend/index.ts', '// Code mixed into the release\n');
  const version = hotfixVersion(1);
  const candidateSha = hotfixCandidate(version);
  annotate(`${packageName}-${version}`, candidateSha);

  expect(() => planFrom(candidateSha)).toThrow('Unexpected change to "apps/frontend/index.ts"');
});

test('rejects a stale saved attempt and refuses to reuse the version after a competing publication', () => {
  const sourceSha = startHotfix();
  const plan = planFrom(sourceSha);
  const version = hotfixVersion(1);
  const candidateSha = hotfixCandidate(version);
  const savedAttempt = { ...plan, version, candidateSha };
  const retry = () => planFrom(sourceSha, canonicalTag, branchRef, [binding], savedAttempt);

  git('update-ref', branchRef, sourceSha, candidateSha);
  git('restore', '--source', sourceSha, '--staged', '--worktree', '--', manifestPath);
  fix('handle competing results');
  expect(retry).toThrow('Saved hotfix attempt is stale');

  annotate(`${packageName}-${version}`, hotfixCandidate(version));
  expect(retry).toThrow(`Published hotfix ${version} conflicts with the saved source or candidate`);
});

test('requires the saved attempt identity and exact candidate from the selected source', () => {
  const sourceSha = startHotfix();
  const plan = planFrom(sourceSha);
  const version = hotfixVersion(1);
  const candidateSha = hotfixCandidate(version);
  git('update-ref', branchRef, sourceSha, candidateSha);
  const savedAttempt = { ...plan, version, candidateSha };
  const retry = (attempt: typeof savedAttempt) => planFrom(sourceSha, canonicalTag, branchRef, [binding], attempt);

  expect(() => retry({ ...savedAttempt, branchRef: competingRef })).toThrow('must match the verified app, base');
  expect(() => retry({ ...savedAttempt, baseTagSha: sourceSha })).toThrow('must match the verified app, base');
  expect(() => retry({ ...savedAttempt, sourceSha: initialSha })).toThrow('must match the verified app, base');
  expect(() => retry({ ...savedAttempt, version: hotfixVersion(2) })).toThrow(
    'conflicts with the verified next version'
  );
  expect(() => retry({ ...savedAttempt, candidateSha: sourceSha })).toThrow('must have');
});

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
    targetVersion,
    status: 'release',
    version: hotfixVersion(1),
    gitTag: `${packageName}-${hotfixVersion(1)}`,
    candidateSha: null
  });
  expect(git('show-ref')).toBe(refs);
  expect(git('symbolic-ref', 'HEAD')).toBe('refs/heads/main');
});

test('verifies a newly cut branch at the base before fixes are added', () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  git('update-ref', branchRef, baseSha);

  expect(planFrom(baseSha)).toMatchObject({
    baseSha,
    sourceSha: baseSha,
    branchRef,
    targetVersion,
    status: 'no-release',
    version: null,
    gitTag: null,
    candidateSha: null
  });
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
