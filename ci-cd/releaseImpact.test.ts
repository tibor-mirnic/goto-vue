import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { readReleaseHistory } from './releaseHistory.ts';
import { mapReleaseImpact } from './releaseImpact.ts';

const api = '@sample/backend';
const nuxt = '@sample/server-rendered';
const vite = '@sample/frontend';
const palette = '@sample/palette';
const ssr = '@sample/palette-ssr';
const ui = '@sample/ui';
const apiFile = 'apps/api/src/index.ts';
const ssrFile = 'packages/domain/palette-ssr/src/index.ts';
const uiFile = 'packages/infrastructure/ui/src/index.ts';
const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
let cwd: string;
let onboardingSha: string;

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
      ...args
    ],
    { cwd, encoding: 'utf8', env: gitEnvironment, stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();

const write = (path: string, content = 'example') => {
  const file = join(cwd, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const manifest = (dir: string, name: string, fields = {}) =>
  write(`${dir}/package.json`, JSON.stringify({ name, version: '0.0.0', private: true, ...fields }));

const deps = (...names: string[]) => Object.fromEntries(names.map((name) => [name, 'workspace:*']));

const commit = (message = 'fix: change an input') => {
  git('add', '.');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};

const impact = (sourceSha: string) =>
  mapReleaseImpact({ cwd, history: readReleaseHistory({ cwd, sourceSha, onboardingSha }) });

const appsByCommit = (sourceSha: string) => impact(sourceSha).map(({ sha, apps }) => [sha, Object.keys(apps)]);

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'release-impact-'));
  git('init', '-qb', 'main');
  write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*/*\n');
  manifest('apps/api', api, { devDependencies: deps(ui) });
  manifest('apps/nuxt', nuxt, { dependencies: deps(palette, ssr), scripts: { build: 'nuxt build' } });
  manifest('apps/vite', vite, { dependencies: deps(palette), scripts: { build: 'vp run vue:typecheck && vp build' } });
  manifest('apps/vite-e2e', '@sample/e2e', { dependencies: deps(ui) });
  manifest('packages/domain/palette', palette, {
    dependencies: deps(ui),
    scripts: { build: 'vp build && vp run declarations' }
  });
  write(
    'packages/domain/palette/vite.config.ts',
    "export default { run: { tasks: { declarations: { command: 'node ../../../tooling/vueTsc.cjs -p tsconfig.build.json' } } } };"
  );
  manifest('packages/domain/palette-ssr', ssr, { dependencies: deps(ui) });
  manifest('packages/infrastructure/ui', ui);
  for (const path of [apiFile, ssrFile, uiFile, 'tooling/vueTsc.cjs']) write(path);
  onboardingSha = commit('chore: establish a workspace');
});

afterEach(() => rmSync(cwd, { recursive: true, force: true }));

test('maps source edits per commit using ownership and production dependencies, regardless of scope', () => {
  write(apiFile, 'API change');
  const apiSha = commit('fix(nuxt): check the response');
  write(ssrFile, 'SSR change');
  const ssrSha = commit('feat: render a new state');
  write(uiFile, 'UI change');
  const uiSha = commit('feat(api): add an input');
  manifest('apps/nuxt', '@sample/uncommitted');

  expect(appsByCommit(uiSha)).toEqual([
    [apiSha, [api]],
    [ssrSha, [nuxt]],
    [uiSha, [vite, nuxt]]
  ]);
  expect(impact(uiSha)[2].apps[vite]).toContainEqual({
    kind: 'dependency',
    path: uiFile,
    dependencyPath: [vite, palette, ui]
  });
});

test('maps an app Dockerfile, the shared Vue build tool, and indeterminate workspace inputs', () => {
  write('apps/api/Dockerfile', 'FROM scratch');
  const docker = commit();
  write('tooling/vueTsc.cjs', 'new tool');
  const tool = commit();
  write('pnpm-lock.yaml', 'lockfileVersion: 9.0');
  const lockfile = commit();
  write('container-input.sh');
  const unknown = commit();

  expect(appsByCommit(unknown)).toEqual([
    [docker, [api]],
    [tool, [vite, nuxt]],
    [lockfile, [api, vite, nuxt]],
    [unknown, [api, vite, nuxt]]
  ]);
  expect(impact(lockfile)[2].apps[api]).toContainEqual({ kind: 'workspace', path: 'pnpm-lock.yaml' });
  expect(impact(unknown)[3].apps[api]).toContainEqual({ kind: 'unclassified', path: 'container-input.sh' });
});

test('counts a Vue build tool reached through a custom Vite+ task dependency', () => {
  manifest('apps/api', api, { scripts: { build: 'vp run compile' } });
  write(
    'apps/api/vite.config.ts',
    `export default { run: { tasks: {
      compile: { command: 'vp build', dependsOn: ['types'] },
      types: { command: 'node ../../tooling/vueTsc.cjs -p tsconfig.vue.json' }
    } } };`
  );
  commit();
  const path = 'tooling/vueTsc.cjs';
  write(path, 'new tool');
  const sourceSha = commit();

  expect(impact(sourceSha).at(-1)?.apps[api]).toEqual([{ kind: 'build-tool', path, dependencyPath: [api] }]);
});

test('uses the old production graph and both file owners when a dependency is removed or moved', () => {
  mkdirSync(join(cwd, 'apps/api/src'), { recursive: true });
  git('mv', uiFile, 'apps/api/src/control.ts');
  manifest('packages/domain/palette', palette);
  manifest('packages/domain/palette-ssr', ssr);
  const sourceSha = commit();

  const [result] = impact(sourceSha);
  expect(Object.keys(result.apps)).toEqual([api, vite, nuxt]);
  expect(result.apps[vite]).toContainEqual({
    kind: 'dependency',
    path: uiFile,
    dependencyPath: [vite, palette, ui]
  });
  expect(result.apps[api]).toContainEqual({ kind: 'app', path: 'apps/api/src/control.ts' });
});

test('excludes identified docs, tests, Storybook, E2E and orchestration in standalone and mixed commits', () => {
  const ignoredChanges = [
    'packages/domain/palette-ssr/src/api/README.md',
    'apps/vite-e2e/package.json',
    'packages/infrastructure/ui/.storybook/main.ts',
    'packages/infrastructure/ui/src/stories/about/About.mdx',
    'packages/infrastructure/ui/src/UiButton.stories.ts',
    'packages/domain/palette/tests/unit.test.ts',
    'tooling/storybook/preview.ts',
    'tooling/oxlintPlugin.mjs',
    'ci-cd/compose.yaml',
    '.github/workflows/release.yaml'
  ].map((path) => {
    write(path);
    return [commit(), []];
  });
  write('README.md');
  write(apiFile, 'API change');
  const mixed = commit();

  expect(appsByCommit(mixed)).toEqual([...ignoredChanges, [mixed, [api]]]);
  expect(impact(mixed).at(-1)?.apps[api]).toEqual([{ kind: 'app', path: apiFile }]);
});

test('counts app public assets even if their names look like docs, tests, or stories', () => {
  const assets = ['apps/vite/public/README.md', 'apps/vite/public/static.test.js', 'apps/vite/public/kit.stories.js'];
  for (const path of assets) write(path);
  write('apps/vite-e2e/public/README.md');
  const sourceSha = commit();

  expect(appsByCommit(sourceSha)).toEqual([[sourceSha, [vite]]]);
  expect(impact(sourceSha)[0].apps[vite]).toEqual(assets.sort().map((path) => ({ kind: 'app', path })));
});

test('reads pnpm package patterns and follows catalog, optional alias, and peer workspace references', () => {
  const kit = '@sample/kit';
  write('pnpm-workspace.yaml', 'packages: [apps/*, "modules/*", "!modules/fixture"]\n');
  manifest('modules/kit', kit, { peerDependencies: { [palette]: '^0.0.0' } });
  manifest('modules/palette', palette);
  manifest('modules/fixture', kit);
  manifest('apps/vite', vite, { optionalDependencies: { 'kit-alias': `workspace:${kit}@*` } });
  manifest('apps/nuxt', nuxt, { dependencies: { [kit]: 'catalog:' } });
  const manifests = commit();

  const path = 'modules/palette/src/hue.ts';
  write(path);
  const sourceSha = commit();
  const [result] = impact(sourceSha).filter(({ sha }) => sha !== manifests);

  expect(Object.keys(result.apps)).toEqual([vite, nuxt]);
  expect(result.apps[vite]).toEqual([{ kind: 'dependency', path, dependencyPath: [vite, kit, palette] }]);
});

test('reports an invalid pnpm workspace file with its revision and path', () => {
  write('pnpm-workspace.yaml', 'packages: [42]\n');
  const sourceSha = commit();

  expect(() => impact(sourceSha)).toThrow(
    `Could not read pnpm workspace patterns from ${sourceSha}:pnpm-workspace.yaml.`
  );
});

test('filters release-only root script edits and counts unrelated root changes', () => {
  write('package.json', JSON.stringify({ private: true }));
  commit();
  write('package.json', JSON.stringify({ private: true, scripts: { 'ci-cd:test': 'vp test run ci-cd/' } }));
  write('ci-cd/newStage.ts');
  const orchestration = commit();
  write('package.json', JSON.stringify({ private: true, engines: { node: '>=24' } }));
  const sourceSha = commit();

  expect(appsByCommit(sourceSha).slice(1)).toEqual([
    [orchestration, []],
    [sourceSha, [api, vite, nuxt]]
  ]);
});

test('uses the actual first parent of a merge and includes its changes once', () => {
  git('switch', '-qc', 'fixture');
  write(apiFile, 'branch API');
  commit();
  git('switch', '-q', 'main');
  write(ssrFile, 'main SSR');
  const firstParent = commit();
  git('merge', '--no-ff', '-qm', 'fix: merge an API change', 'fixture');
  const sourceSha = git('rev-parse', 'HEAD');

  expect(appsByCommit(sourceSha)).toEqual([
    [firstParent, [nuxt]],
    [sourceSha, [api]]
  ]);
});

test('maps a root commit against an empty tree if included in the supplied history', () => {
  const history = readReleaseHistory({ cwd, sourceSha: onboardingSha, onboardingSha });
  const root = { sha: onboardingSha, parentSha: undefined, subject: 'chore: establish a workspace', message: '' };
  history.apps[api].commits = [root];

  const [result] = mapReleaseImpact({ cwd, history });

  expect(Object.keys(result.apps)).toEqual([api, vite, nuxt]);
  expect(result.apps[api]).toContainEqual({ kind: 'app', path: apiFile });
});
