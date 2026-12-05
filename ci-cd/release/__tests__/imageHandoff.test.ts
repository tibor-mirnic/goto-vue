import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { formatReleaseTag } from '../evidence.ts';
import { createHotfixReleasePlan } from '../hotfixPlan.ts';
import { readImageHandoff } from '../imageHandoff.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const primary = { packageName: '@demo/web', directory: 'apps/front-office', version: '0.1.0' };
const secondary = { packageName: '@sample/web', directory: 'apps/admin-console', version: '0.0.1' };
const unaffected = { packageName: '@demo/api', directory: 'apps/service', version: '0.0.0' };
const registryNamespace = 'registry.example/team';
let cwd: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: gitEnvironment,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();

const write = (path: string, content: string) => {
  const file = join(cwd, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const manifest = ({ packageName, directory }: typeof primary, version: string) =>
  write(`${directory}/package.json`, JSON.stringify({ name: packageName, version, private: true }));

const commit = (message: string) => {
  git('add', '.');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};

const metadata = (apps: readonly (typeof primary)[]) => {
  const releaseCommitSubject = `chore: release ${apps.length} ${apps.length === 1 ? 'app' : 'apps'}`;
  const entries = apps.map(({ packageName, version }) => `${packageName}:v${version}`).join('\n');
  return {
    releaseCommitSubject,
    releaseCommitMessage: `${releaseCommitSubject}\n\n${entries}`,
    gitTags: apps.map(({ packageName, version }) => formatReleaseTag(packageName, version))
  };
};

const prepare = (apps = [primary, secondary], messageApps = apps) => {
  for (const app of [unaffected, ...apps]) manifest(app, '0.0.0');
  const sourceSha = commit('build: establish the source');
  git('tag', 'onboarding', sourceSha);
  for (const app of apps) manifest(app, app.version);
  const details = metadata(messageApps);
  const candidateSha = commit(details.releaseCommitMessage);
  return { status: 'release', preparationDir: cwd, sourceSha, candidateSha, apps, ...details };
};

const validate = (handoff: ReturnType<typeof prepare>, namespace = registryNamespace) =>
  readImageHandoff(JSON.stringify(handoff), { cwd, sourceSha: handoff.sourceSha, registryNamespace: namespace });

test('binds a hotfix candidate to the independently selected app, base, branch and release attempt', () => {
  const branchRef = 'refs/heads/customer-recovery';
  const baseVersion = '1.4.2';
  const targetVersion = '1.4.3';
  const baseTag = `${primary.packageName}-v${baseVersion}`;
  manifest(primary, '1.4.1');
  commit('build: establish the source');
  manifest(primary, baseVersion);
  const baseSha = commit(`chore: release ${primary.packageName}:v${baseVersion}`);
  git('tag', '-a', baseTag, '-m', `Image: registry.example/team/demo/web@sha256:${'c'.repeat(64)}`, baseSha);
  git('switch', '-qc', 'customer-recovery');
  write(`${primary.directory}/src/index.ts`, 'export const limit = 20;\n');
  const sourceSha = commit('fix: raise the default limit');
  const activeBranches = [{ packageName: primary.packageName, targetVersion, branchRef }];
  const plan = createHotfixReleasePlan({
    cwd,
    selection: { baseTag, branchRef, sourceSha },
    activeBranches
  });
  const { status, gitTag, version } = plan;
  expect(status).toBe('release');
  expect(version).toBe(`${targetVersion}-hotfix.1`);
  if (!version) throw new Error('Expected a hotfix version.');

  git('switch', '-q', '--detach', sourceSha);
  manifest(primary, version);
  write(
    `${primary.directory}/CHANGELOG.md`,
    `# ${primary.packageName}\n\n## ${version}\n\n- fix: raise the default limit\n`
  );
  const app = { ...primary, version };
  const details = metadata([app]);
  const candidateSha = commit(details.releaseCommitMessage);
  const hotfix = { ...plan, status, version, gitTag, candidateSha };
  const preparation = { status, preparationDir: cwd, sourceSha, candidateSha, apps: [app], ...details };
  const options = { cwd, sourceSha, registryNamespace, hotfix: { expected: hotfix, activeBranches } };
  const refs = git('show-ref', '--head');

  expect(gitTag).toBe(`${primary.packageName}-${version}`);
  expect(readImageHandoff(JSON.stringify({ ...preparation, hotfix }), options)).toEqual({
    ...preparation,
    hotfix,
    apps: [{ ...app, repository: 'registry.example/team/demo/web', candidateTag: `candidate-${candidateSha}` }]
  });
  expect(() => readImageHandoff(JSON.stringify(preparation), options)).toThrow(/hotfix selection/i);
  expect(() => readImageHandoff(JSON.stringify({ ...preparation, hotfix }), { cwd, sourceSha })).toThrow(
    /hotfix selection/i
  );
  expect(() => readImageHandoff(JSON.stringify(preparation), { cwd, sourceSha, registryNamespace })).toThrow(/X\.Y\.Z/);
  expect(git('show-ref', '--head')).toBe(refs);

  git('tag', '-fa', baseTag, '-m', `Image: registry.example/team/demo/web@sha256:${'0'.repeat(64)}`, baseSha);
  expect(() => readImageHandoff(JSON.stringify({ ...preparation, hotfix }), options)).toThrow(/verified app, base/i);
});

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'release-image-handoff-')));
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Release Fixture');
  git('config', 'user.email', 'fixture@example.test');
  write('.gitignore', 'dist/\n');
});

afterEach(() => rmSync(cwd, { recursive: true, force: true }));

test('names scoped apps from their manifests and keeps equal basenames distinct without writing Git state', () => {
  const handoff = prepare();
  write('dist/ignored.txt', 'ignored output');
  const refs = git('show-ref', '--head');
  const index = readFileSync(join(cwd, '.git/index'));
  const candidateTag = `candidate-${handoff.candidateSha}`;

  expect(validate(handoff)).toEqual({
    ...handoff,
    apps: [
      { ...primary, repository: 'registry.example/team/demo/web', candidateTag },
      { ...secondary, repository: 'registry.example/team/sample/web', candidateTag }
    ]
  });
  expect(git('show-ref', '--head')).toBe(refs);
  expect(readFileSync(join(cwd, '.git/index'))).toEqual(index);
  expect(readFileSync(join(cwd, 'dist/ignored.txt'), 'utf8')).toBe('ignored output');
});

test('uses the exact candidate manifest version in the Git tag and image alias', () => {
  const app = { ...primary, packageName: '@demo/web-app', version: '1.2.3' };
  const handoff = prepare([app]);

  const validated = validate(handoff);
  if (validated.status !== 'release') throw new Error('Expected a release handoff.');
  const [{ repository, version, candidateTag }] = validated.apps;
  expect(validated.gitTags).toEqual(['@demo/web-app-1.2.3']);
  expect(`${repository}:${version}`).toBe('registry.example/team/demo/web-app:1.2.3');
  expect(candidateTag).toBe(`candidate-${handoff.candidateSha}`);
  expect(handoff.releaseCommitMessage).toBe('chore: release 1 app\n\n@demo/web-app:v1.2.3');
  expect(() => validate({ ...handoff, gitTags: ['@demo/web-app-v1.2.3'] })).toThrow(/ordered Git tags/i);
});

test.each([
  'https://registry.example/team',
  'registry/team',
  'registry.example:0/team',
  'registry.example/team/',
  'registry.example/team//subgroup',
  'registry.example/group:tag',
  'registry.example/Group',
  '[2001:::1]:5000/team',
  'registry.example/team\n'
])('rejects invalid registry namespace %j', (namespace) => {
  expect(() => validate(prepare(), namespace)).toThrow(/registry namespace/i);
});

test.each(['localhost:5000', '[2001:db8::1]:5000', 'REGISTRY'])(
  'names an unscoped package in a namespace on registry %s',
  (host) => {
    const app = { ...primary, packageName: 'release__web' };
    const handoff = prepare([app]);
    const namespace = `${host}/work-team/staging`;
    const validated = validate(handoff, namespace);
    if (validated.status !== 'release') throw new Error('Expected a release handoff.');
    expect(validated.apps).toEqual([
      {
        ...app,
        repository: `${namespace}/release__web`,
        candidateTag: `candidate-${handoff.candidateSha}`
      }
    ]);
  }
);

test.each(['@demo/_web', '@demo/web-', '@demo/web___kit'])('rejects an unrepresentable npm package name %s', (name) => {
  expect(() => validate(prepare([{ ...primary, packageName: name }]))).toThrow(/image repository/i);
});

test('rejects a destination whose repository path exceeds the length limit', () => {
  const handoff = prepare();
  expect(() => validate(handoff, `registry.example/${'a'.repeat(250)}`)).toThrow(/image repository/i);
});

test('rejects repeat destinations in the candidate app list', () => {
  const handoff = prepare();
  expect(() => validate({ ...handoff, apps: [primary, primary, secondary] })).toThrow(/duplicate.*image/i);
});

test('rejects an abbreviated candidate SHA and a different full candidate SHA', () => {
  const handoff = prepare();
  expect(() => validate({ ...handoff, candidateSha: handoff.candidateSha.slice(0, 12) })).toThrow(/full commit SHA/i);
  expect(() => validate({ ...handoff, candidateSha: handoff.sourceSha })).toThrow(/HEAD.*candidate/i);
});

test('rejects a candidate whose sole parent differs from the selected source', () => {
  const handoff = prepare();
  const candidateSha = git('commit-tree', 'HEAD^{tree}', '-m', handoff.releaseCommitMessage);
  git('checkout', '--detach', candidateSha);
  expect(() => validate({ ...handoff, candidateSha })).toThrow(/sole parent/i);
});

test('checks the independently selected source and preparation directory', () => {
  const handoff = prepare();
  expect(() =>
    readImageHandoff(JSON.stringify(handoff), { cwd, sourceSha: handoff.candidateSha, registryNamespace })
  ).toThrow(/selected source/i);
  expect(() => validate({ ...handoff, preparationDir: join(cwd, 'apps') })).toThrow(/preparation directory/i);
});

test.each(['staged', 'unstaged', 'untracked'])('rejects %s worktree changes and preserves the index', (state) => {
  const handoff = prepare();
  if (state === 'untracked') write('local.txt', 'new file');
  else manifest(primary, '0.2.0');
  if (state === 'staged') git('add', '.');
  const index = readFileSync(join(cwd, '.git/index'));
  expect(() => validate(handoff)).toThrow(/checkout.*clean/i);
  expect(readFileSync(join(cwd, '.git/index'))).toEqual(index);
});

test.each(['assume-unchanged', 'skip-worktree'])('rejects dirty paths hidden by %s', (flag) => {
  const handoff = prepare();
  git('update-index', `--${flag}`, '--', `${primary.directory}/package.json`);
  manifest(primary, '0.2.0');
  const index = readFileSync(join(cwd, '.git/index'));

  expect(git('status', '--porcelain=v1')).toBe('');
  expect(() => validate(handoff)).toThrow(/checkout.*changed.*apps\/front-office\/package.json/s);
  expect(readFileSync(join(cwd, '.git/index'))).toEqual(index);
});

test.each(['assume-unchanged', 'skip-worktree'])('accepts a clean full checkout with %s', (flag) => {
  const handoff = prepare();
  git('config', 'core.splitIndex', 'true');
  git('update-index', '--split-index');
  git('update-index', `--${flag}`, '--', `${primary.directory}/package.json`);
  const index = readFileSync(join(cwd, '.git/index'));
  const sharedIndexes = readdirSync(join(cwd, '.git')).filter((file) => file.startsWith('sharedindex.'));

  expect(validate(handoff).status).toBe('release');
  expect(readFileSync(join(cwd, '.git/index'))).toEqual(index);
  expect(readdirSync(join(cwd, '.git')).filter((file) => file.startsWith('sharedindex.'))).toEqual(sharedIndexes);
});

test('rejects a sparse checkout that omits tracked app files', () => {
  const handoff = prepare();
  git('sparse-checkout', 'set', '--cone', '--sparse-index', primary.directory);
  const index = readFileSync(join(cwd, '.git/index'));

  expect(git('status', '--porcelain=v1')).toBe('');
  expect(() => validate(handoff)).toThrow(/checkout.*changed.*apps\/admin-console\/package.json/s);
  expect(readFileSync(join(cwd, '.git/index'))).toEqual(index);
});

test.each([
  { apps: [primary], reason: /app list/i },
  { apps: [secondary, primary], reason: /app list/i },
  { apps: [{ ...primary, directory: 'apps/web' }, secondary], reason: /directory/i },
  { apps: [{ ...primary, version: '0.2.0' }, secondary], reason: /version/i }
])('rejects incorrect ordered app metadata $apps', ({ apps, reason }) => {
  const handoff = prepare();
  expect(() => validate({ ...handoff, apps, ...metadata(apps) })).toThrow(reason);
});

test('rejects an omitted versioned app even when the Git commit and handoff omit it together', () => {
  const handoff = prepare([primary, secondary], [primary]);
  expect(() => validate({ ...handoff, apps: [primary] })).toThrow(/app list/i);
});

test('rejects a candidate whose raw commit message differs from the handoff', () => {
  const handoff = prepare([primary, secondary], [secondary, primary]);
  expect(() => validate({ ...handoff, ...metadata([primary, secondary]) })).toThrow(/candidate commit message/i);
});

test('rejects reordered Git tags', () => {
  const handoff = prepare();
  expect(() => validate({ ...handoff, gitTags: [...handoff.gitTags].reverse() })).toThrow(/ordered Git tags/i);
});

test('accepts an actual no-release preparation result without a registry namespace', () => {
  write('pnpm-workspace.yaml', 'packages: [apps/*]\n');
  manifest(primary, '0.0.0');
  const sourceSha = commit('build: establish a workspace');
  const result = execFileSync(
    join(root, 'node_modules/.bin/vpx'),
    ['--silent', join(root, 'ci-cd/release.ts'), '--prepare', '--source-sha', sourceSha, '--onboarding-sha', sourceSha],
    { cwd, encoding: 'utf8', env: gitEnvironment, stdio: ['ignore', 'pipe', 'pipe'] }
  );

  expect(readImageHandoff(result, { cwd, sourceSha })).toEqual({ status: 'no-release', sourceSha });
  expect(git('rev-parse', 'HEAD')).toBe(sourceSha);
});
