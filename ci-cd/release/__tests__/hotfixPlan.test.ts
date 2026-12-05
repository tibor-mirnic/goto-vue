import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { inspectTrustedHotfix } from '../hotfixContext.ts';
import { inspectHotfixPlan } from '../hotfixPlan.ts';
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
const currentPolicyAnnotation = `${image}\nHotfix-Impact-Policy: 2`;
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
  createHotfixReleasePlan({
    cwd,
    selection: { baseTag, branchRef: selectedRef, sourceSha },
    activeBranches
  });

const savedHotfix = (sourceSha: string, candidateSha: string) => ({
  selection: { baseTag: canonicalTag, branchRef, sourceSha },
  activeBranches: [binding],
  baseTagSha: git('rev-parse', `refs/tags/${canonicalTag}`),
  candidateSha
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

const ignoreNpmrc = () => {
  write('.dockerignore', '.npmrc\n');
  write('.npmrc', 'engine-strict=false\n');
  commit('build: establish the Docker context');
};

const changeIgnoredNpmrc = () => {
  write('.npmrc', 'engine-strict=true\n');
  return commit('fix: enable engine checks');
};

const workerBaseVersion = '2.0.1';
const workerTargetVersion = '2.0.2';
const firstWorkerVersion = `${workerTargetVersion}-hotfix.1`;
const workerBaseTag = `${otherApp}-${workerBaseVersion}`;
const independentApp = '@sample/console';
const independentManifestPath = 'apps/console/package.json';
const independentBaseVersion = '3.1.1';
const independentBaseTag = `${independentApp}-${independentBaseVersion}`;
const sharedBranches = [
  binding,
  { packageName: otherApp, targetVersion: workerTargetVersion, branchRef },
  { packageName: independentApp, targetVersion: '3.1.2', branchRef }
];

const startSharedHotfixLine = () => {
  const dependentManifest = (version: string) => ({
    name: packageName,
    version,
    dependencies: { [otherApp]: 'workspace:*' }
  });
  write(manifestPath, JSON.stringify(dependentManifest('1.4.1')));
  manifest(independentManifestPath, independentApp, '3.1.0');
  commit('chore: add console and link the frontend to its worker');

  manifest(otherManifestPath, otherApp, workerBaseVersion);
  const workerBaseSha = commit(`chore: release 1 app\n\n${otherApp}:v${workerBaseVersion}`);
  annotate(workerBaseTag, workerBaseSha);

  write(manifestPath, JSON.stringify(dependentManifest(baseVersion)));
  manifest(independentManifestPath, independentApp, independentBaseVersion);
  const baseSha = commit(
    `chore: release 2 apps\n\n${independentApp}:v${independentBaseVersion}\n${packageName}:v${baseVersion}`
  );
  for (const tag of [canonicalTag, independentBaseTag]) annotate(tag, baseSha);
  git('switch', '-qC', branchRef.slice('refs/heads/'.length), baseSha);
  return (version: string, annotation = image) => {
    write(manifestPath, JSON.stringify(dependentManifest(version)));
    const candidateSha = commit(`chore: release 1 app\n\n${packageName}:v${version}`);
    annotate(`${packageName}-${version}`, candidateSha, annotation);
    return candidateSha;
  };
};

const workerFix = (description: string) => {
  write('apps/worker/index.ts', `// ${description}\n`);
  return commit(`fix: ${description}`);
};

const workerCandidate = (version: string) => {
  manifest(otherManifestPath, otherApp, version);
  return commit(`chore: release 1 app\n\n${otherApp}:v${version}`);
};

const publishWorker = (version: string, annotation = image) => {
  const candidateSha = workerCandidate(version);
  annotate(`${otherApp}-${version}`, candidateSha, annotation);
  return candidateSha;
};

const inspectSharedLine = (sourceSha: string, baseTag = canonicalTag) =>
  inspectHotfixPlan({ cwd, selection: { baseTag, branchRef, sourceSha }, activeBranches: sharedBranches });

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

test('retries an earlier policy hotfix and advances its sequence while applying current rules to fresh work', () => {
  ignoreNpmrc();
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  git('switch', '-qC', branchRef.slice('refs/heads/'.length), baseSha);
  const sourceSha = changeIgnoredNpmrc();
  const version = hotfixVersion(1);
  const gitTag = `${packageName}-${version}`;
  expect(planFrom(sourceSha).status).toBe('no-release');

  git('switch', '-q', '--detach', sourceSha);
  const candidateSha = hotfixCandidate(version);
  const retry = () => inspectTrustedHotfix(cwd, savedHotfix(sourceSha, candidateSha));
  expect(retry).toThrow('Saved hotfix attempt requires unreleased image impact');

  annotate(gitTag, candidateSha);
  git('update-ref', branchRef, candidateSha, sourceSha);
  expect(planFrom(candidateSha).status).toBe('no-release');
  expect(retry().plan).toMatchObject({ version, candidateSha });

  git('switch', '-q', branchRef.slice('refs/heads/'.length));
  const nextSha = fix('handle empty results');
  expect(inspectSharedLine(nextSha)).toMatchObject({
    plan: { version: hotfixVersion(2) },
    priorHotfixTags: [{ name: gitTag, objectSha: git('rev-parse', `refs/tags/${gitTag}`) }],
    app: { contributions: [{ sha: nextSha }] }
  });
  expect(retry().plan).toMatchObject({ version, candidateSha });
});

test('preserves a published hotfix based on the earlier Vue build heuristic', () => {
  write(
    'apps/frontend/vite.config.ts',
    'export default { run: { tasks: { check: "node ../../tooling/vueTsc.cjs" } } };\n'
  );
  write('tooling/vueTsc.cjs', 'module.exports = () => 1;\n');
  commit('build: add the Vue check');
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  git('switch', '-qC', branchRef.slice('refs/heads/'.length), baseSha);
  write('tooling/vueTsc.cjs', 'module.exports = () => 2;\n');
  const sourceSha = commit('fix: correct the Vue check');
  expect(planFrom(sourceSha).status).toBe('no-release');

  const version = hotfixVersion(1);
  const candidateSha = hotfixCandidate(version);
  annotate(`${packageName}-${version}`, candidateSha);
  expect(inspectTrustedHotfix(cwd, savedHotfix(sourceSha, candidateSha)).plan).toMatchObject({ version, candidateSha });
});

test.each([
  ['Hotfix-Impact-Policy: 2', 'requires unreleased image impact'],
  ['Hotfix-Impact-Policy: 99', 'unsupported or repeated Hotfix-Impact-Policy'],
  ['Hotfix-Impact-Policy: 2\nHotfix-Impact-Policy: 99', 'unsupported or repeated Hotfix-Impact-Policy']
])('validates a published hotfix with policy declaration %j', (declaration, error) => {
  ignoreNpmrc();
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  git('switch', '-qC', branchRef.slice('refs/heads/'.length), baseSha);
  changeIgnoredNpmrc();
  const version = hotfixVersion(1);
  const candidateSha = hotfixCandidate(version);
  annotate(`${packageName}-${version}`, candidateSha, `${image}\n${declaration}`);

  expect(() => planFrom(candidateSha)).toThrow(error);
});

test('preserves a shared worker fix as impact and ignores its verified hotfix metadata for other apps', () => {
  const publishFrontend = startSharedHotfixLine();
  const sourceSha = workerFix('handle empty jobs');
  expect(inspectSharedLine(sourceSha)).toMatchObject({
    plan: { version: hotfixVersion(1) },
    app: { contributions: [{ sha: sourceSha }] }
  });
  expect(inspectSharedLine(sourceSha, workerBaseTag).plan.version).toBe(firstWorkerVersion);

  const frontendReleaseSha = publishFrontend(hotfixVersion(1));
  expect(inspectSharedLine(frontendReleaseSha, workerBaseTag)).toMatchObject({
    plan: { version: firstWorkerVersion },
    app: { contributions: [{ sha: sourceSha }] }
  });
  const workerReleaseSha = publishWorker(firstWorkerVersion);
  git('tag', 'build-2026.1.0', workerReleaseSha);

  expect(inspectSharedLine(workerReleaseSha).plan.status).toBe('no-release');
  expect(inspectSharedLine(workerReleaseSha, workerBaseTag).plan.status).toBe('no-release');
  expect(inspectSharedLine(workerReleaseSha, independentBaseTag).plan.status).toBe('no-release');

  const newSourceSha = workerFix('retry stalled jobs');
  expect(inspectSharedLine(newSourceSha)).toMatchObject({
    plan: { version: hotfixVersion(2) },
    app: { contributions: [{ sha: newSourceSha }] }
  });
  expect(inspectSharedLine(newSourceSha, independentBaseTag).plan.status).toBe('no-release');
});

test('uses a verified worker publication on the shared line despite a later worker release on a different branch', () => {
  const publishFrontend = startSharedHotfixLine();
  workerFix('handle empty jobs');
  publishFrontend(hotfixVersion(1));
  const sharedTip = publishWorker(firstWorkerVersion);

  git('switch', '-qC', competingRef.slice('refs/heads/'.length), sharedTip);
  workerFix('handle sequential jobs');
  publishWorker(`${workerTargetVersion}-hotfix.2`);

  expect(inspectSharedLine(sharedTip).plan.status).toBe('no-release');
});

test('keeps an earlier verified worker release excluded after a later malformed tag', () => {
  const publishFrontend = startSharedHotfixLine();
  workerFix('handle empty jobs');
  publishFrontend(hotfixVersion(1));
  publishWorker(firstWorkerVersion);

  write('docs/help.md', 'Worker documentation\n');
  const docsSha = commit('docs: describe worker behavior');
  const malformedTag = `${otherApp}-${workerTargetVersion}-hotfix.2`;
  git('tag', malformedTag, docsSha);

  expect(() => inspectSharedLine(docsSha, workerBaseTag)).toThrow(`Tag ${malformedTag} must be annotated`);
  expect(inspectSharedLine(docsSha).plan.status).toBe('no-release');

  const sourceSha = workerFix('retry stalled jobs');
  const claimSha = publishWorker(`${workerTargetVersion}-hotfix.3`);
  expect(inspectSharedLine(claimSha)).toMatchObject({
    plan: { version: hotfixVersion(2) },
    app: { contributions: [{ sha: sourceSha }, { sha: claimSha }] }
  });
});

test.each(['direct', 'nested'])('retains a worker release with a conflicting %s tag on the same commit', (kind) => {
  const publishFrontend = startSharedHotfixLine();
  workerFix('handle empty jobs');
  publishFrontend(hotfixVersion(1));
  const claimSha = publishWorker(firstWorkerVersion);
  annotate(`${otherApp}-v${firstWorkerVersion}`, kind === 'nested' ? `${otherApp}-${firstWorkerVersion}` : claimSha);

  expect(inspectSharedLine(claimSha)).toMatchObject({
    plan: { version: hotfixVersion(2) },
    app: { contributions: [{ sha: claimSha }] }
  });
});

test('keeps a verified worker release excluded despite another app tagging the same commit', () => {
  const publishFrontend = startSharedHotfixLine();
  workerFix('handle empty jobs');
  publishFrontend(hotfixVersion(1));
  const workerReleaseSha = publishWorker(firstWorkerVersion);
  annotate(`${independentApp}-3.1.2-hotfix.1`, workerReleaseSha);

  expect(() => inspectSharedLine(workerReleaseSha, independentBaseTag)).toThrow(
    `The hotfix commit message must declare only ${independentApp}`
  );
  expect(inspectSharedLine(workerReleaseSha).plan.status).toBe('no-release');
});

test('keeps a tagged worker release with no new worker impact in the dependent frontend history', () => {
  const publishFrontend = startSharedHotfixLine();
  workerFix('handle empty jobs');
  publishWorker(firstWorkerVersion);
  publishFrontend(hotfixVersion(1));

  const secondWorkerVersion = `${workerTargetVersion}-hotfix.2`;
  const claimSha = publishWorker(secondWorkerVersion, currentPolicyAnnotation);
  expect(() => inspectSharedLine(claimSha, workerBaseTag)).toThrow(
    `Published hotfix ${otherApp}-${secondWorkerVersion} requires unreleased image impact`
  );
  expect(inspectSharedLine(claimSha)).toMatchObject({
    plan: { version: hotfixVersion(2) },
    app: { contributions: [{ sha: claimSha }] }
  });
});

test('excludes verified sibling hotfix metadata published under the earlier policy', () => {
  ignoreNpmrc();
  const publishFrontend = startSharedHotfixLine();
  workerFix('handle empty jobs');
  publishWorker(firstWorkerVersion);
  publishFrontend(hotfixVersion(1));

  changeIgnoredNpmrc();
  const workerReleaseSha = publishWorker(`${workerTargetVersion}-hotfix.2`);
  expect(inspectSharedLine(workerReleaseSha, workerBaseTag).plan.status).toBe('no-release');
  expect(inspectSharedLine(workerReleaseSha).plan.status).toBe('no-release');
});

test('keeps a tagged worker release whose preceding version has no verified tag in frontend history', () => {
  const publishFrontend = startSharedHotfixLine();
  workerFix('handle empty jobs');
  workerCandidate(firstWorkerVersion);
  publishFrontend(hotfixVersion(1));
  const newSourceSha = workerFix('retry stalled jobs');
  const claimSha = publishWorker(`${workerTargetVersion}-hotfix.2`);

  expect(inspectSharedLine(claimSha)).toMatchObject({
    plan: { version: hotfixVersion(2) },
    app: { contributions: [{ sha: newSourceSha }, { sha: claimSha }] }
  });
});

test.each(['untagged metadata', 'tagged source edit'])('retains a worker release claim with %s', (claim) => {
  const publishFrontend = startSharedHotfixLine();
  workerFix('handle empty jobs');
  publishFrontend(hotfixVersion(1));

  if (claim === 'tagged source edit') write('apps/worker/index.ts', '// Handle stalled jobs\n');
  const claimSha = workerCandidate(firstWorkerVersion);
  if (claim === 'tagged source edit') annotate(`${otherApp}-${firstWorkerVersion}`, claimSha);

  expect(inspectSharedLine(claimSha)).toMatchObject({
    plan: { version: hotfixVersion(2) },
    app: { contributions: [{ sha: claimSha }] }
  });
});

test('requires a frontend hotfix with the current policy to have impact beyond verified worker release metadata', () => {
  const publishFrontend = startSharedHotfixLine();
  workerFix('handle empty jobs');
  publishFrontend(hotfixVersion(1));

  publishWorker(firstWorkerVersion);

  const frontendReleaseSha = publishFrontend(hotfixVersion(2), currentPolicyAnnotation);
  expect(() => inspectSharedLine(frontendReleaseSha)).toThrow(
    `Published hotfix ${packageName}-${hotfixVersion(2)} requires unreleased image impact`
  );
});

test('preserves a previously published frontend hotfix whose only historical impact was worker release metadata', () => {
  const publishFrontend = startSharedHotfixLine();
  workerFix('handle empty jobs');
  publishFrontend(hotfixVersion(1));
  const sourceSha = publishWorker(firstWorkerVersion);
  expect(inspectSharedLine(sourceSha).plan.status).toBe('no-release');

  const version = hotfixVersion(2);
  const candidateSha = publishFrontend(version);
  expect(inspectTrustedHotfix(cwd, savedHotfix(sourceSha, candidateSha)).plan).toMatchObject({ version, candidateSha });
  expect(inspectSharedLine(candidateSha).plan.status).toBe('no-release');
});

test('ignores a verified stable worker release when scoring dependent frontend hotfix impact', () => {
  const publishFrontend = startSharedHotfixLine();
  workerFix('handle empty jobs');
  publishFrontend(hotfixVersion(1));

  const workerReleaseSha = publishWorker(workerTargetVersion);

  expect(inspectSharedLine(workerReleaseSha).plan.status).toBe('no-release');
});

test('keeps the same saved candidate and version before and after publication and a branch advance', () => {
  const sourceSha = startHotfix();
  const version = hotfixVersion(1);
  const candidateSha = hotfixCandidate(version);
  const context = savedHotfix(sourceSha, candidateSha);
  const retry = () => inspectTrustedHotfix(cwd, context).plan;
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

test.each([image, currentPolicyAnnotation])('requires source impact for annotated hotfix %j', (annotation) => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  git('switch', '-qC', branchRef.slice('refs/heads/'.length), baseSha);
  write('apps/frontend/README.md', 'Frontend documentation\n');
  commit('docs: describe frontend');
  const version = hotfixVersion(1);
  annotate(`${packageName}-${version}`, hotfixCandidate(version), annotation);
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
  const version = hotfixVersion(1);
  const candidateSha = hotfixCandidate(version);
  const context = savedHotfix(sourceSha, candidateSha);
  const retry = () => inspectTrustedHotfix(cwd, context).plan;

  git('update-ref', branchRef, sourceSha, candidateSha);
  git('restore', '--source', sourceSha, '--staged', '--worktree', '--', manifestPath);
  fix('handle competing results');
  expect(retry).toThrow('Saved hotfix attempt is stale');

  annotate(`${packageName}-${version}`, hotfixCandidate(version));
  expect(retry).toThrow(`Published hotfix ${version} conflicts with the saved source or candidate`);
});

test('requires the saved attempt identity and exact candidate from the selected source', () => {
  const sourceSha = startHotfix();
  const version = hotfixVersion(1);
  const candidateSha = hotfixCandidate(version);
  git('update-ref', branchRef, sourceSha, candidateSha);
  const context = savedHotfix(sourceSha, candidateSha);
  const retry = (attempt: typeof context) => inspectTrustedHotfix(cwd, attempt);

  git('update-ref', competingRef, sourceSha);
  expect(() => retry({ ...context, selection: { ...context.selection, branchRef: competingRef } })).toThrow(
    'only active branch'
  );
  expect(() => retry({ ...context, baseTagSha: sourceSha })).toThrow('must match the trusted tag object');
  expect(() => retry({ ...context, selection: { ...context.selection, sourceSha: initialSha } })).toThrow(
    'Saved hotfix attempt is stale'
  );

  git('switch', '-q', '--detach', sourceSha);
  const wrongVersion = hotfixCandidate(hotfixVersion(2));
  expect(() => retry({ ...context, candidateSha: wrongVersion })).toThrow('conflicts with the verified next version');
  const wrongParent = git(
    'commit-tree',
    `${candidateSha}^{tree}`,
    '-p',
    initialSha,
    '-m',
    `chore: release 1 app\n\n${packageName}:v${version}`
  );
  expect(() => retry({ ...context, candidateSha: wrongParent })).toThrow('must have');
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

test('reserves the stable branch from the selected source and allows main as a maintenance branch', () => {
  const baseSha = release();
  annotate(canonicalTag, baseSha);
  write('.changeset/config.json', JSON.stringify({ baseBranch: 'release/stable' }));
  write('apps/frontend/index.ts', '// Fix empty search results\n');
  const sourceSha = commit('fix: handle an empty search');
  const mainRef = 'refs/heads/main';
  const stableRef = 'refs/heads/release/stable';
  git('update-ref', stableRef, sourceSha);
  write('.changeset/config.json', JSON.stringify({ baseBranch: 'main' }));

  expect(planFrom(sourceSha, canonicalTag, mainRef, [{ ...binding, branchRef: mainRef }])).toMatchObject({
    status: 'release',
    branchRef: mainRef
  });
  expect(() => planFrom(sourceSha, canonicalTag, stableRef, [{ ...binding, branchRef: stableRef }])).toThrow(
    'requires a separate branch from release/stable'
  );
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
