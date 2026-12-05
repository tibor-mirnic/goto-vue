import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { createReleasePlan, mapReleaseImpact, readReleaseHistory } from '../../release.ts';
import {
  dockerfileForApp,
  isReleaseAppDirectory,
  isRepositoryRelativePath,
  readReleaseConfig
} from '../releaseConfig.ts';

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
  manifest('apps/nuxt', nuxt, {
    dependencies: deps(palette, ssr),
    scripts: {
      build: 'vp run build:dependencies && nuxt build',
      'build:dependencies': `vp run --filter "${nuxt}^..." --concurrency-limit 1 build`
    }
  });
  manifest('apps/vite', vite, { dependencies: deps(palette), scripts: { build: 'vp run compile && vp build' } });
  write(
    'apps/vite/vite.config.ts',
    `import { defineConfig } from 'vite-plus';
    export default defineConfig(async () => {
      return { run: { tasks: { compile: { command: 'vp build', dependsOn: ['${palette}#build'] } } } };
    });`
  );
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

test.each([
  'node --max-old-space-size=4096 ../../tooling/vueTsc.cjs -p tsconfig.vue.json',
  'node --enable-source-maps -- "../../tooling/vueTsc.cjs" -p tsconfig.vue.json',
  'node -- ../../tooling/vueTsc.cjs -p tsconfig.vue.json',
  'node --require ./configure.cjs ../../tooling/vueTsc.cjs -p tsconfig.vue.json'
])('counts the Vue tool as the Node entry point in %s', (build) => {
  manifest('apps/api', api, { scripts: { build } });
  commit();
  const path = 'tooling/vueTsc.cjs';
  write(path, 'new tool');
  const sourceSha = commit();

  expect(impact(sourceSha).at(-1)?.apps[api]).toEqual([{ kind: 'build-tool', path, dependencyPath: [api] }]);
});

test.each([
  'node --max-old-space-size=4096 ./build.cjs ../../tooling/vueTsc.cjs',
  'node --enable-source-maps -- ./build.cjs ../../tooling/vueTsc.cjs',
  'node --require ../../tooling/vueTsc.cjs ./build.cjs'
])('ignores a Vue tool reference outside the Node entry point in %s', (build) => {
  manifest('apps/api', api, { scripts: { build } });
  commit();
  write('tooling/vueTsc.cjs', 'new tool');
  const sourceSha = commit();

  expect(impact(sourceSha).at(-1)?.apps[api]).toBeUndefined();
});

test('reports unsupported Node options that leave the Vue tool entry point unresolved', () => {
  manifest('apps/api', api, {
    scripts: { build: 'node --title build ../../tooling/vueTsc.cjs -p tsconfig.vue.json' }
  });
  commit();
  write('tooling/vueTsc.cjs', 'new tool');
  const sourceSha = commit();

  expect(() => impact(sourceSha)).toThrow(`Cannot resolve production task ${api}#build in apps/api`);
});

test('follows production builds into a workspace dependency with a custom manifest task', () => {
  write(
    'packages/domain/palette/vite.config.ts',
    `import { defineConfig } from 'vite-plus';
    const dependencyBuilds = [{ task: 'build', from: 'dependencies' as const }];
    export default defineConfig({ run: { tasks: {
      declarations: { command: 'tsc', dependsOn: dependencyBuilds }
    } } });`
  );
  manifest('packages/infrastructure/ui', ui, {
    scripts: { build: 'vp run compile', compile: 'node "../../../tooling/vueTsc.cjs" -p tsconfig.vue.json' }
  });
  commit();
  const path = 'tooling/vueTsc.cjs';
  write(path, 'new tool');
  const sourceSha = commit();

  expect(impact(sourceSha).at(-1)?.apps).toEqual({
    [vite]: [{ kind: 'build-tool', path, dependencyPath: [vite, palette, ui] }],
    [nuxt]: [{ kind: 'build-tool', path, dependencyPath: [nuxt, palette, ui] }]
  });
});

test('ignores Vue tool references in unrelated checks and dependency builds', () => {
  manifest('apps/api', api, { dependencies: deps(ui), scripts: { build: 'vp run compile' } });
  write(
    'apps/api/vite.config.ts',
    `export default { run: { tasks: {
      compile: { command: 'echo "node ../../tooling/vueTsc.cjs" && tsc', dependsOn: ['prepare'] },
      prepare: { command: 'tsc' },
      check: { command: 'node ../../tooling/vueTsc.cjs' }
    } } };`
  );
  manifest('packages/infrastructure/ui', ui, { scripts: { build: 'node ../../../tooling/vueTsc.cjs' } });
  commit();
  const path = 'tooling/vueTsc.cjs';
  write(path, 'new tool');
  const sourceSha = commit();

  expect(impact(sourceSha).at(-1)?.apps[api]).toBeUndefined();
});

test('uses the prior revision when a build stops invoking the Vue tool', () => {
  manifest('apps/api', api, {
    scripts: { build: 'vp run compile', compile: 'node ../../tooling/vueTsc.cjs' }
  });
  commit();
  manifest('apps/api', api, { scripts: { build: 'tsc' } });
  const path = 'tooling/vueTsc.cjs';
  write(path, 'new tool');
  const sourceSha = commit();

  expect(impact(sourceSha).at(-1)?.apps[api]).toContainEqual({ kind: 'build-tool', path, dependencyPath: [api] });
});

test('reports a reachable dynamic Vite+ task when analyzing a Vue tool edit', () => {
  manifest('apps/api', api, { scripts: { build: 'vp run compile' } });
  write(
    'apps/api/vite.config.ts',
    `const command = () => 'node ../../tooling/vueTsc.cjs';
    export default { run: { tasks: { compile: { command: command() } } } };`
  );
  commit();
  write('tooling/vueTsc.cjs', 'new tool');
  const sourceSha = commit();

  expect(() => impact(sourceSha)).toThrow(`Cannot resolve production task ${api}#compile in apps/api`);
});

test('starts a build declared in a parenthesized Vite+ config callback', () => {
  write(
    'apps/api/vite.config.ts',
    `import { defineConfig } from 'vite-plus';
    export default defineConfig(() => ({ run: { tasks: { build: 'node ../../tooling/vueTsc.cjs' } } }));`
  );
  commit();
  const path = 'tooling/vueTsc.cjs';
  write(path, 'new tool');
  const sourceSha = commit();

  expect(impact(sourceSha).at(-1)?.apps[api]).toEqual([{ kind: 'build-tool', path, dependencyPath: [api] }]);
});

test('records an explicit workspace task even when the app does not depend on its package', () => {
  const tools = '@sample/build-tools';
  manifest('apps/api', api, { scripts: { build: `vp run ${tools}#compile` } });
  manifest('packages/infrastructure/build-tools', tools, { scripts: { compile: 'node ../../../tooling/vueTsc.cjs' } });
  commit();
  const path = 'tooling/vueTsc.cjs';
  write(path, 'new tool');
  const sourceSha = commit();

  expect(impact(sourceSha).at(-1)?.apps[api]).toEqual([{ kind: 'build-tool', path, dependencyPath: [api, tools] }]);
});

test.each(['vp run --cache compile', 'vp run compile && echo done > build.log'])(
  'traces the Vue tool from %s',
  (build) => {
    manifest('apps/api', api, { scripts: { build, compile: 'node ../../tooling/vueTsc.cjs' } });
    commit();
    const path = 'tooling/vueTsc.cjs';
    write(path, 'new tool');
    const sourceSha = commit();

    expect(impact(sourceSha).at(-1)?.apps[api]).toEqual([{ kind: 'build-tool', path, dependencyPath: [api] }]);
  }
);

test('follows workspace development and peer tasks selected by a production build', () => {
  const regular = '@sample/regular-tool';
  const dev = '@sample/dev-tool';
  const peer = '@sample/peer-tool';
  const optional = '@sample/optional-tool';
  manifest('apps/api', api, {
    scripts: { build: `vp run --filter "${api}^..." compile` },
    dependencies: deps(regular),
    devDependencies: deps(dev),
    peerDependencies: deps(peer),
    optionalDependencies: deps(optional)
  });
  for (const name of [regular, dev, peer, optional]) {
    manifest(`packages/infrastructure/${name.split('/')[1]}`, name, {
      scripts: { compile: 'node ../../../tooling/vueTsc.cjs' }
    });
  }
  commit();
  const path = 'tooling/vueTsc.cjs';
  write(path, 'new tool');
  const sourceSha = commit();

  expect(impact(sourceSha).at(-1)?.apps[api]).toEqual(
    [dev, peer, regular].map((name) => ({ kind: 'build-tool', path, dependencyPath: [api, name] }))
  );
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

test('discovers apps enabled by a config-only commit and applies path exceptions to their public assets', () => {
  const worker = '@sample/worker';
  write('pnpm-workspace.yaml', 'packages: ["apps/*", "packages/*/*", "services/**"]\n');
  onboardingSha = commit('chore: track service workspace packages');
  manifest('services/region/worker', worker, { version: '1.2.3' });
  const before = commit();
  write('ci-cd/release.yaml', JSON.stringify({ schemaVersion: 1, apps: { include: ['apps/*', 'services/**'] } }));
  const enabled = commit();
  const asset = 'services/region/worker/public/settings.test.js';
  write(asset);
  const sourceSha = commit();
  manifest('services/region/worker', '@sample/worktree');
  write('ci-cd/release.yaml', 'invalid uncommitted contents');

  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });
  expect(history.apps[worker]).toMatchObject({ baselineSha: before, currentVersion: '1.2.3' });
  expect(appsByCommit(sourceSha)).toEqual([
    [before, []],
    [enabled, [worker]],
    [sourceSha, [worker]]
  ]);
  expect(impact(sourceSha).at(-1)?.apps[worker]).toEqual([{ kind: 'app', path: asset }]);
});

test('selects only the app whose effective image repository changed', () => {
  write(
    'ci-cd/release.yaml',
    JSON.stringify({ schemaVersion: 1, images: { repositories: { [api]: 'products/backend' } } })
  );
  const sourceSha = commit();

  expect(impact(sourceSha)[0].apps).toEqual({ [api]: [{ kind: 'app', path: 'ci-cd/release.yaml' }] });
});

test('uses effective release settings and limits configured inputs to the apps that load them', () => {
  const configPath = 'ci-cd/release.yaml';
  write(
    configPath,
    JSON.stringify({
      schemaVersion: 1,
      apps: { include: ['apps/*'], exclude: ['apps/*-e2e'] },
      images: { dockerfile: '{appDir}/Dockerfile', repositories: { [api]: 'sample/backend' } },
      git: { identity: { name: 'Release Automation', email: 'automation@example.test' } },
      impact: { sharedInputs: [], appInputs: [] }
    })
  );
  const defaults = commit();
  write('.dockerignore', 'ci-cd/shared.md\n');
  write('apps/api/Dockerfile.dockerignore', 'ci-cd/release.yaml\n');
  const ignore = commit();
  write(
    configPath,
    JSON.stringify({
      schemaVersion: 1,
      images: { repositories: { [api]: 'products/backend' } },
      impact: {
        sharedInputs: ['ci-cd/shared.md'],
        appInputs: [{ apps: ['apps/api'], paths: ['artifacts/backend/**'] }]
      }
    })
  );
  const configured = commit();
  write('ci-cd/shared.md');
  const shared = commit();
  write('artifacts/backend/schema.json');
  const sourceSha = commit();
  const results = impact(sourceSha);

  expect(appsByCommit(sourceSha)).toEqual([
    [defaults, []],
    [ignore, [api, vite, nuxt]],
    [configured, [api, vite, nuxt]],
    [shared, [api]],
    [sourceSha, [api]]
  ]);
  expect(results.at(-1)?.apps[api]).toEqual([{ kind: 'app', path: 'artifacts/backend/schema.json' }]);
});

test('attributes a configured Dockerfile and its overriding ignore rules to the matching app', () => {
  const dockerfile = 'ci-cd/containers/apps/api/Buildfile';
  write('.dockerignore', 'ci-cd/\n');
  write(
    'ci-cd/release.yaml',
    JSON.stringify({ schemaVersion: 1, images: { dockerfile: 'ci-cd/containers/{appDir}/Buildfile' } })
  );
  onboardingSha = commit('chore: configure container paths');
  write(dockerfile, 'FROM scratch\n');
  write(`${dockerfile}.dockerignore`, 'ci-cd/\n');
  const sourceSha = commit();

  expect(impact(sourceSha)[0].apps).toEqual({
    [api]: [
      { kind: 'app', path: dockerfile },
      { kind: 'app', path: `${dockerfile}.dockerignore` }
    ]
  });
});

test('counts a legacy Dockerfile ignore path as an ordinary input when using a Containerfile', () => {
  write('ci-cd/release.yaml', JSON.stringify({ schemaVersion: 1, images: { dockerfile: '{appDir}/Containerfile' } }));
  write('apps/api/Containerfile', 'FROM scratch\n');
  onboardingSha = commit('chore: select the Containerfile');
  const path = 'apps/api/Dockerfile.dockerignore';
  write(path);
  const sourceSha = commit();

  expect(impact(sourceSha)[0].apps).toEqual({ [api]: [{ kind: 'app', path }] });
});

test('counts another app’s active Dockerfile as an explicit context input when the Docker rules allow it', () => {
  const apiDockerfile = 'ci-cd/containers/apps/api/Containerfile';
  const nuxtDockerfile = 'ci-cd/containers/apps/nuxt/Containerfile';
  write(
    'ci-cd/release.yaml',
    JSON.stringify({
      schemaVersion: 1,
      images: { dockerfile: 'ci-cd/containers/{appDir}/Containerfile' },
      impact: { sharedInputs: [nuxtDockerfile], appInputs: [{ apps: ['apps/vite'], paths: [apiDockerfile] }] }
    })
  );
  write('.dockerignore', 'ci-cd/containers/\n');
  write('ci-cd/containers/apps/vite/Containerfile.dockerignore', '');
  for (const path of [apiDockerfile, nuxtDockerfile]) write(path, 'FROM scratch\n');
  onboardingSha = commit('chore: configure container paths and input rules');

  write(apiDockerfile, 'FROM scratch\n# updated app input\n');
  const appChange = commit();
  write(nuxtDockerfile, 'FROM scratch\n# updated shared input\n');
  const sourceSha = commit();

  expect(appsByCommit(sourceSha)).toEqual([
    [appChange, [api, vite]],
    [sourceSha, [vite, nuxt]]
  ]);
  expect(impact(sourceSha)[1].apps[vite]).toEqual([{ kind: 'workspace', path: nuxtDockerfile }]);
});

test('preserves literal historical app directories and Docker paths with punctuation', () => {
  const directory = 'apps/client (EU) [v2] $&';
  const name = '@sample/client-eu';
  manifest(directory, name);
  const sourceSha = commit();

  expect(readReleaseHistory({ cwd, sourceSha, onboardingSha }).apps[name].currentVersion).toBe('0.0.0');
  expect(impact(sourceSha)[0].apps[name]).toEqual([{ kind: 'app', path: `${directory}/package.json` }]);
  expect(isRepositoryRelativePath(directory)).toBe(true);
  expect(dockerfileForApp(readReleaseConfig(git, sourceSha), directory)).toBe(`${directory}/Dockerfile`);
});

test.each([
  '../example',
  'apps/.. /example',
  'apps//example',
  '/apps/example',
  'apps\\example',
  'C:/apps',
  'apps/.Git'
])('rejects an unsafe literal repository path %s', (path) => {
  expect(isRepositoryRelativePath(path)).toBe(false);
});

test('reports an unsafe checkout path when it matches release app discovery', () => {
  const config = readReleaseConfig(git, onboardingSha);

  expect(() => isReleaseAppDirectory(config, 'apps/client:eu')).toThrow(
    'Unsafe release app directory "apps/client:eu".'
  );
  expect(isReleaseAppDirectory(config, 'packages/client:eu')).toBe(false);
});

test('rejects a directory where a configured app manifest should be', () => {
  write('ci-cd/release.yaml', JSON.stringify({ schemaVersion: 1, apps: { include: ['services/*'] } }));
  write('services/worker/package.json/fixture');
  const sourceSha = commit();

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(
    `App manifest ${sourceSha}:services/worker/package.json must be a regular file.`
  );
});

test('loads a valid Git identity from the requested commit despite a dirty configuration file', () => {
  const identity = { name: 'Example Release Automation', email: 'automation+releases@example.test' };
  write('ci-cd/release.yaml', JSON.stringify({ schemaVersion: 1, git: { identity } }));
  const sourceSha = commit();
  write('ci-cd/release.yaml', 'invalid uncommitted contents');

  expect(readReleaseConfig(git, sourceSha).git.identity).toEqual(identity);
  expect(readReleaseConfig(git, onboardingSha).git.identity).toEqual({
    name: 'Goto Release',
    email: 'release@goto-vue.invalid'
  });
});

test.each([
  [{ schemaVersion: 2 }, 'schemaVersion'],
  [{ app: ['apps/*'] }, 'release.app'],
  [{ apps: { include: 'apps/*' } }, 'apps.include'],
  [{ apps: { exclude: ['assets/../apps/*'] } }, 'apps.exclude'],
  [{ apps: { include: ['/apps/**'] } }, 'apps.include'],
  [{ images: { dockerfile: '{appDir}/../Dockerfile' } }, 'images.dockerfile'],
  [{ images: { dockerfile: '{appDir}/.. /Dockerfile' } }, 'images.dockerfile'],
  [{ images: { dockerfile: '{appDir}/{unknown}' } }, 'images.dockerfile'],
  [{ images: { repositories: { [api]: 'registry.example.test:5000/team/api' } } }, 'images.repositories'],
  [{ images: { repositories: { [api]: 'team/api,push=false' } } }, 'images.repositories'],
  [{ git: { identity: { name: 'Release\nOperator', email: 'operator@example.test' } } }, 'git.identity.name'],
  [{ git: { identity: { name: 'Release Operator', email: 'operator@example.test>\n' } } }, 'git.identity.email'],
  [{ impact: { sharedInputs: ['config\\secrets'] } }, 'impact.sharedInputs'],
  [{ impact: { appInputs: [{ apps: ['apps/*'], paths: ['../../input'] }] } }, 'impact.appInputs[0].paths']
])('rejects an invalid committed release policy setting %# (%s)', (settings, field) => {
  write('ci-cd/release.yaml', JSON.stringify({ schemaVersion: 1, ...settings }));
  const sourceSha = commit();

  expect(() => readReleaseConfig(git, sourceSha)).toThrow(`${sourceSha}:ci-cd/release.yaml:`);
  expect(() => readReleaseConfig(git, sourceSha)).toThrow(field);
});

test('requires a regular file for committed release policy', () => {
  write('ci-cd/alternative.yaml', 'schemaVersion: 1\n');
  symlinkSync('alternative.yaml', join(cwd, 'ci-cd/release.yaml'));
  const sourceSha = commit();

  expect(() => readReleaseConfig(git, sourceSha)).toThrow(
    `Expected a regular file at ${sourceSha}:ci-cd/release.yaml.`
  );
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
  write('package.json', JSON.stringify({ private: true, scripts: { 'ci-cd:release:test': 'vp test run ci-cd/' } }));
  write('ci-cd/newStage.ts');
  const orchestration = commit();
  write('package.json', JSON.stringify({ private: true, engines: { node: '>=24' } }));
  const sourceSha = commit();

  expect(appsByCommit(sourceSha).slice(1)).toEqual([
    [orchestration, []],
    [sourceSha, [api, vite, nuxt]]
  ]);
});

test('plans no release for files excluded by the repository Docker context', async () => {
  write('package.json', JSON.stringify({ private: true }));
  write('.dockerignore', readFileSync(new URL('../../../.dockerignore', import.meta.url), 'utf8'));
  onboardingSha = commit('chore: configure the Docker context');
  write('.env.example');
  const env = commit();
  write('apps/api/.npmrc', 'engine-strict=true\n');
  const sourceSha = commit();

  expect(appsByCommit(sourceSha)).toEqual([
    [env, []],
    [sourceSha, []]
  ]);
  expect(await createReleasePlan({ cwd, sourceSha, onboardingSha })).toMatchObject({ status: 'no-release' });
});

test('uses the Dockerfile override and the last matching rule for repository-relative paths', () => {
  write('.dockerignore', '**/.env.*\n**/.npmrc\n');
  write('apps/api/Dockerfile', 'FROM scratch\n');
  write(
    'apps/api/Dockerfile.dockerignore',
    '\uFEFF# Docker context\r\n /settings/ \r\n!settings/deep/\r\nsettings/deep/.env.secret\r\n'
  );
  onboardingSha = commit('chore: configure the Docker contexts');
  write('settings/deep/.env.example');
  write('settings/deep/.env.secret');
  write('settings/.env.example');
  write('.npmrc', 'engine-strict=true\n');
  const localInputs = commit();
  write('container-input.sh');
  const sourceSha = commit();

  const [local, unknown] = impact(sourceSha);
  expect(local).toMatchObject({ sha: localInputs });
  expect(local.apps).toEqual({
    [api]: [
      { kind: 'unclassified', path: 'settings/deep/.env.example' },
      { kind: 'workspace', path: '.npmrc' }
    ]
  });
  expect(unknown.apps).toEqual(
    Object.fromEntries([api, vite, nuxt].map((app) => [app, [{ kind: 'unclassified', path: 'container-input.sh' }]]))
  );
});

test('uses the committed rules from each side for added and removed build inputs', () => {
  const override = 'apps/api/Dockerfile.dockerignore';
  const excludes = '**/.env.*\napps/api/Dockerfile.dockerignore\napps/api/Dockerfile\n';
  write('.dockerignore', excludes);
  write('apps/api/Dockerfile', 'FROM scratch\n');
  write(override, `${excludes}!.env.removed\n`);
  write('.env.removed');
  onboardingSha = commit('chore: configure the Docker contexts');
  git('rm', '.env.removed');
  write('.env.added');
  write(override, `${excludes}!.env.added\n`);
  write('apps/api/Dockerfile', 'FROM scratch\n# revised build\n');
  const sourceSha = commit();
  write('.dockerignore', '**\n');
  write(override, '**\n');

  expect(impact(sourceSha)[0].apps).toEqual({
    [api]: [
      { kind: 'app', path: 'apps/api/Dockerfile' },
      { kind: 'app', path: override },
      { kind: 'unclassified', path: '.env.added' },
      { kind: 'unclassified', path: '.env.removed' }
    ]
  });
});

test('attributes ignore rule changes to the apps that load them on either side', () => {
  const override = 'apps/api/Dockerfile.dockerignore';
  write('.dockerignore', '**/.env.*\n.dockerignore\n');
  write('apps/api/Dockerfile', 'FROM scratch\n');
  write(override, `${override}\n`);
  onboardingSha = commit('chore: configure the Docker contexts');
  write('.dockerignore', '**/.env.*\n.dockerignore\n**/.npmrc\n');
  const rootRules = commit();
  git('rm', override);
  const removedOverride = commit();
  write('.npmrc', 'engine-strict=true\n');
  const withoutOverride = commit();
  write(override, '');
  const emptyOverride = commit();
  write('.npmrc', 'engine-strict=false\n');
  const sourceSha = commit();

  expect(appsByCommit(sourceSha)).toEqual([
    [rootRules, [vite, nuxt]],
    [removedOverride, [api]],
    [withoutOverride, []],
    [emptyOverride, [api]],
    [sourceSha, [api]]
  ]);
  expect(impact(sourceSha)[1].apps[api]).toEqual([{ kind: 'app', path: override }]);
});

test('reports a symbolic-link Docker ignore file with its committed revision and path', () => {
  write('context.rules', '**/.env.*\n');
  symlinkSync('context.rules', join(cwd, '.dockerignore'));
  const sourceSha = commit();

  expect(() => impact(sourceSha)).toThrow(`Expected a regular file at ${sourceSha}:.dockerignore.`);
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

test('reuses adjacent workspace snapshots and reads the actual parent across a history gap', () => {
  write(apiFile, 'API change');
  const first = commit();
  const paletteManifest = 'packages/domain/palette/package.json';
  const ssrManifest = 'packages/domain/palette-ssr/package.json';
  manifest('packages/domain/palette', palette);
  manifest('packages/domain/palette-ssr', ssr);
  write(uiFile, 'UI change while removing the dependency');
  const removal = commit();
  write(uiFile, 'UI change after removing the dependency');
  const sourceSha = commit();

  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });
  const treeShas: string[] = [];
  const trackedGit = (...args: string[]) => {
    if (args[0] === 'ls-tree' && args[1] === '--full-tree') treeShas.push(args[3]);
    return git(...args);
  };
  const linear = mapReleaseImpact({ cwd, history, git: trackedGit });

  expect(linear.map(({ sha, apps }) => [sha, apps])).toEqual([
    [first, { [api]: [{ kind: 'app', path: apiFile }] }],
    [
      removal,
      {
        [vite]: [
          { kind: 'dependency', path: paletteManifest, dependencyPath: [vite, palette] },
          { kind: 'dependency', path: uiFile, dependencyPath: [vite, palette, ui] }
        ],
        [nuxt]: [
          { kind: 'dependency', path: ssrManifest, dependencyPath: [nuxt, ssr] },
          { kind: 'dependency', path: paletteManifest, dependencyPath: [nuxt, palette] },
          { kind: 'dependency', path: uiFile, dependencyPath: [nuxt, palette, ui] }
        ]
      }
    ],
    [sourceSha, {}]
  ]);
  expect(treeShas).toEqual([onboardingSha, first, removal, sourceSha]);

  for (const app of Object.values(history.apps)) app.commits = app.commits.filter(({ sha }) => sha !== removal);
  treeShas.length = 0;
  const discontinuous = mapReleaseImpact({ cwd, history, git: trackedGit });

  expect(discontinuous).toEqual([linear[0], linear[2]]);
  expect(treeShas).toEqual([onboardingSha, first, removal, sourceSha]);
});
