import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const app = '@example/worker';
const library = '@example/queue';
const appManifest = 'apps/worker/package.json';
const configFile = '.changeset/config.json';
const config = { privatePackages: { version: true, tag: false }, changelog: '@changesets/cli/changelog' };
let fixture: string;
let cwd: string;
let onboardingSha: string;
let toolsLog: string;
let instrument: string;
let snapshotRoot: string;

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
    { cwd, encoding: 'utf8' }
  ).trim();

const write = (path: string, content: string) => {
  const file = join(cwd, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const commit = (subject: string) => {
  git('add', '.');
  git('commit', '-qm', subject);
  return git('rev-parse', 'HEAD');
};

const snapshot = () => ({
  status: git('--no-optional-locks', 'status', '--porcelain=v1'),
  index: readFileSync(join(cwd, '.git/index')),
  head: git('rev-parse', 'HEAD'),
  refs: git('show-ref'),
  app: readFileSync(join(cwd, appManifest))
});

const run = (sourceSha: string, ...args: string[]) => {
  writeFileSync(toolsLog, '');
  const result = spawnSync(
    join(root, 'node_modules/.bin/vpx'),
    ['--silent', join(root, 'ci-cd/release.ts'), '--source-sha', sourceSha, '--onboarding-sha', onboardingSha, ...args],
    {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        NODE_DISABLE_COMPILE_CACHE: '1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(instrument).href}`]
          .filter(Boolean)
          .join(' '),
        RELEASE_TOOLS_LOG: toolsLog,
        TMPDIR: snapshotRoot
      }
    }
  );
  return { ...result, calls: readFileSync(toolsLog, 'utf8').split('\n').filter(Boolean) };
};

const releaseSource = () => {
  write('apps/worker/src/index.ts', 'export const limit = 1;\n');
  return commit('feat: limit parallel jobs');
};

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'release-native-'));
  cwd = join(fixture, 'checkout');
  toolsLog = join(fixture, 'native-tools.log');
  instrument = join(fixture, 'instrument.mjs');
  snapshotRoot = join(fixture, 'snapshots');
  mkdirSync(cwd);
  mkdirSync(snapshotRoot);
  git('init', '-qb', 'main');
  write('package.json', JSON.stringify({ name: 'example-workspace', private: true }));
  write('pnpm-workspace.yaml', 'packages: [apps/*, packages/*, "!packages/excluded"]\n');
  write('.gitignore', 'node_modules/\n');
  write(appManifest, JSON.stringify({ name: app, version: '1.2.3', private: true }));
  write('packages/queue/package.json', JSON.stringify({ name: library, version: '0.1.0', private: true }));
  // An excluded manifest shares the app's name. The package loader must honor the negated workspace glob.
  write('packages/excluded/package.json', JSON.stringify({ name: app, version: '9.0.0', private: true }));
  mkdirSync(join(cwd, 'docs/example'), { recursive: true });
  symlinkSync('../../package.json', join(cwd, 'docs/example/package.json'));
  onboardingSha = commit('build: establish a workspace');
  mkdirSync(join(cwd, 'node_modules'));
  symlinkSync(join(root, 'node_modules/vite-plus'), join(cwd, 'node_modules/vite-plus'), 'dir');

  const tools = [
    ['@changesets/assemble-release-plan', 'assembleReleasePlan'],
    ['@changesets/apply-release-plan', 'applyReleasePlan']
  ].map(([specifier, name]) => [import.meta.resolve(specifier), name]);
  // Observe calls to the installed implementations in both the CLI and its application subprocess.
  writeFileSync(
    instrument,
    `
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
const tools = new Map(${JSON.stringify(tools)});
registerHooks({
  load(url, context, nextLoad) {
    const name = tools.get(url);
    if (!name) return nextLoad(url, context);
    return {
      format: 'module',
      shortCircuit: true,
      source: \`
        import { appendFileSync } from 'node:fs';
        import { \${name} as original } from \${JSON.stringify(url + '?releaseTestOriginal')};
        export const \${name} = (...args) => {
          appendFileSync(process.env.RELEASE_TOOLS_LOG, \${JSON.stringify(name + '\\n')});
          return original(...args);
        };
      \`
    };
  }
});
`
  );
});

afterEach(() => rmSync(fixture, { recursive: true, force: true }));

test('assembles the selected revision once in preview and once in complete stable preparation', () => {
  write(configFile, JSON.stringify(config));
  commit('build: configure Changesets');
  const sourceSha = releaseSource();
  const before = snapshot();
  const preview = run(sourceSha);
  expect(preview.status, preview.stderr).toBe(0);
  expect(preview.calls).toEqual(['assembleReleasePlan']);
  const planned = JSON.parse(preview.stdout);
  expect(planned.apps).toEqual([
    expect.objectContaining({ packageName: app, bump: 'minor', proposedVersion: '1.3.0' })
  ]);
  expect(snapshot()).toEqual(before);

  const preparation = run(sourceSha, '--prepare');
  expect(preparation.status, preparation.stderr).toBe(0);
  expect(preparation.calls).toEqual(['assembleReleasePlan', 'applyReleasePlan']);
  const candidate = JSON.parse(preparation.stdout);
  expect(candidate).toMatchObject({
    sourceSha,
    gitTags: planned.gitTags,
    releaseCommitMessage: planned.releaseCommitMessage
  });
  expect(JSON.parse(git('show', `HEAD:${appManifest}`)).version).toBe(planned.apps[0].proposedVersion);
  expect(readdirSync(snapshotRoot)).toEqual([]);
});

test('reads the pinned config and graph while preserving staged and unstaged changes', () => {
  const legacySha = releaseSource();
  write(configFile, JSON.stringify(config));
  const configuredSha = commit('build: add Changesets configuration');
  write(configFile, JSON.stringify({ ...config, ignore: [app] }));
  const ignoredSha = commit('build: ignore the worker in Changesets');
  write(configFile, '{ malformed config');
  const malformedSha = commit('build: change Changesets configuration');
  write(configFile, JSON.stringify(config));
  git('add', configFile);
  write(appManifest, JSON.stringify({ name: app, version: '9.0.0', private: true }));
  const before = snapshot();

  for (const sha of [legacySha, configuredSha]) {
    const preview = run(sha);
    expect(preview.status, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout).apps[0].proposedVersion).toBe('1.3.0');
    expect(preview.calls).toEqual(['assembleReleasePlan']);
  }
  const noRelease = run(onboardingSha);
  expect(noRelease.status, noRelease.stderr).toBe(0);
  expect(JSON.parse(noRelease.stdout).status).toBe('no-release');
  expect(noRelease.calls).toEqual([]);

  const ignored = run(ignoredSha);
  expect(ignored.status).toBe(1);
  expect(ignored.stderr).toContain('Changesets differs from the release plan');
  expect(ignored.stdout).toBe('');

  const malformed = run(malformedSha);
  expect(malformed.status).toBe(1);
  expect(malformed.stderr).toContain('Invalid .changeset/config.json');
  expect(malformed.stdout).toBe('');
  expect(malformed.calls).toEqual([]);

  onboardingSha = malformedSha;
  const malformedWithoutChanges = run(malformedSha);
  expect(malformedWithoutChanges.status).toBe(1);
  expect(malformedWithoutChanges.stderr).toContain('Invalid .changeset/config.json');
  expect(malformedWithoutChanges.calls).toEqual([]);
  expect(snapshot()).toEqual(before);
  expect(readdirSync(snapshotRoot)).toEqual([]);
});

test.each(['dependent', 'fixed mismatch'])('rejects native release changes from %s before applying', (cause) => {
  if (cause === 'dependent') {
    write(
      'packages/queue/package.json',
      JSON.stringify({
        name: library,
        version: '0.1.0',
        private: true,
        dependencies: { [app]: 'workspace:*' }
      })
    );
    write(configFile, JSON.stringify(config));
  } else {
    write(configFile, JSON.stringify({ ...config, fixed: [[app, library]] }));
  }
  onboardingSha = commit('build: configure workspace release behavior');
  const sourceSha = releaseSource();
  const before = snapshot();
  for (const args of [[], ['--prepare']]) {
    const result = run(sourceSha, ...args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/Changesets differs from the release plan[\s\S]*@example\/queue/);
    expect(result.calls).toEqual(['assembleReleasePlan']);
  }
  expect(snapshot()).toEqual(before);
});
