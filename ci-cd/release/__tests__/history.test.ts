import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { readReleaseHistory } from '../../release.ts';
import { formatReleaseTagAnnotation, parseReleaseTagAnnotation } from '../evidence.ts';

const apps = ['api', 'nuxt', 'vite'] as const;
const digest = 'b'.repeat(64);
const imageAnnotation = `Image: registry.example.test/team/container@sha256:${digest}`;
const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
let directory: string;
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

const manifest = (app: string, version: string, extra = {}) =>
  write(`apps/${app}/package.json`, JSON.stringify({ name: `@sample/${app}`, private: true, version, ...extra }));

const commit = (...messageArgs: string[]) => {
  git('add', '.');
  git('commit', ...messageArgs);
  return git('rev-parse', 'HEAD');
};

const tag = (appVersion: string, image = imageAnnotation) => git('tag', '-a', appVersion, '-m', image);

const change = (path: string, subject: string) => {
  write(path, subject);
  return commit('-m', subject);
};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'release-history-'));
  cwd = join(directory, 'repo');
  mkdirSync(cwd);
  git('init', '-q', '-b', 'main');
  for (const app of apps) manifest(app, '0.0.0');
  onboardingSha = commit('-m', 'chore: add private apps');
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

test('uses committed onboarding versions and walks through the supplied source, excluding onboarding', () => {
  const first = change('apps/api/src/example.ts', 'fix: handle empty input');
  write('apps/vite/src/example.ts', 'example');
  const sourceSha = commit('-m', 'feat: simplify the interface', '-m', 'BREAKING CHANGE: the route has changed');
  change('apps/nuxt/src/example.ts', 'fix: a later change');
  manifest('api', '9.0.0');

  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });

  expect(history.sourceSha).toBe(sourceSha);
  for (const app of apps) {
    expect(history.apps[`@sample/${app}`]).toMatchObject({ baselineSha: onboardingSha, currentVersion: '0.0.0' });
    expect(history.apps[`@sample/${app}`].commits.map(({ sha }) => sha)).toEqual([first, sourceSha]);
  }
  expect(history.apps['@sample/api'].commits[1]).toMatchObject({
    parentSha: first,
    subject: 'feat: simplify the interface',
    message: expect.stringContaining('BREAKING CHANGE: the route has changed')
  });
});

test('keys apps by the scoped package name from the source manifest', () => {
  manifest('vite', '0.0.0', { name: '@sample/web-host' });
  const sourceSha = commit('-m', 'refactor: rename the frontend package');
  manifest('vite', '1.0.0', { name: '@sample/later-name' });
  commit('-m', 'refactor: rename the frontend package again');
  manifest('vite', '2.0.0', { name: '@sample/worktree-name' });

  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });

  expect(history.apps['@sample/web-host']).toMatchObject({ packageName: '@sample/web-host', currentVersion: '0.0.0' });
  expect(Object.keys(history.apps)).toEqual(['@sample/api', '@sample/nuxt', '@sample/web-host']);
});

test('keeps apps with the same unscoped name distinct and excludes E2E fixtures', () => {
  manifest('alpha-container', '0.0.0', { name: '@first/worker' });
  manifest('beta-container', '0.0.0', { name: '@second/worker' });
  manifest('beta-e2e', '0.0.0', { name: '@second/worker' });
  const onboarding = commit('-m', 'feat: add workers and integration tests');

  manifest('alpha-container', '0.0.1', { name: '@first/worker' });
  const sourceSha = commit('-m', 'chore: release @first/worker:v0.0.1');
  tag('@first/worker-v0.0.1');

  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha: onboarding });
  expect(Object.keys(history.apps).sort()).toEqual([
    '@first/worker',
    '@sample/api',
    '@sample/nuxt',
    '@sample/vite',
    '@second/worker'
  ]);
  expect(history.apps['@first/worker']).toMatchObject({ baselineSha: sourceSha, currentVersion: '0.0.1' });
  expect(history.apps['@second/worker']).toMatchObject({
    baselineSha: onboarding,
    currentVersion: '0.0.0',
    commits: []
  });
});

test('uses Git tag prefixes from package names with underscores in the scope or name', () => {
  manifest('first', '0.0.0', { name: '@north/_client' });
  manifest('second', '0.0.0', { name: '@_scope/ui' });
  const onboarding = commit('-m', 'feat: add scoped apps');
  manifest('first', '0.1.0', { name: '@north/_client' });
  manifest('second', '0.2.0', { name: '@_scope/ui' });
  const sourceSha = commit('-m', 'chore: release @north/_client:v0.1.0, @_scope/ui:v0.2.0');
  tag('@north/_client-v0.1.0');
  tag('@_scope/ui-v0.2.0');

  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha: onboarding });
  expect(history.apps['@north/_client']).toMatchObject({ baselineSha: sourceSha, currentVersion: '0.1.0' });
  expect(history.apps['@_scope/ui']).toMatchObject({ baselineSha: sourceSha, currentVersion: '0.2.0' });
});

test('includes an app introduction after onboarding and uses its initial manifest version', () => {
  const previous = change('README.md', 'docs: describe upcoming services');
  manifest('queue-runner', '1.4.0', { name: '@sample/executor' });
  const introduced = commit('-m', 'feat: add a queue worker');
  const sourceSha = change('apps/queue-runner/src/worker.ts', 'fix: acknowledge the completed job');

  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });
  expect(history.apps['@sample/executor']).toMatchObject({ baselineSha: previous, currentVersion: '1.4.0' });
  expect(history.apps['@sample/executor'].commits.map(({ sha }) => sha)).toEqual([introduced, sourceSha]);
});

test('rejects a source manifest version that differs from its onboarding baseline', () => {
  manifest('api', '2.0.0');
  const sourceSha = commit('-m', 'fix: handle an empty queue');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(
    /apps\/api\/package\.json.*0\.0\.0.*2\.0\.0/
  );
});

test('rejects a manual version change after an app introduction', () => {
  manifest('queue-runner', '1.4.0');
  commit('-m', 'feat: add a queue worker');
  manifest('queue-runner', '2.0.0');
  const sourceSha = commit('-m', 'fix: handle an empty queue');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(
    /apps\/queue-runner\/package\.json.*1\.4\.0.*2\.0\.0/
  );
});

test('retains releases across directory moves and filters releases of removed apps', () => {
  manifest('api', '0.0.1');
  const apiRelease = commit('-m', 'chore: release @sample/api:v0.0.1');
  tag('@sample/api-v0.0.1');
  manifest('nuxt', '0.1.0');
  commit('-m', 'chore: release @sample/nuxt:v0.1.0');
  tag('@sample/nuxt-v0.1.0');

  git('mv', 'apps/api', 'apps/gateway');
  git('rm', '-r', 'apps/nuxt');
  const sourceSha = commit('-m', 'refactor: move the gateway and remove an obsolete frontend');

  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });
  expect(Object.keys(history.apps).sort()).toEqual(['@sample/api', '@sample/vite']);
  expect(history.apps['@sample/api']).toMatchObject({ baselineSha: apiRelease, currentVersion: '0.0.1' });
  expect(history.apps['@sample/api'].commits.map(({ sha }) => sha)).toEqual([sourceSha]);
  expect(history.apps['@sample/vite'].commits.map(({ sha }) => sha)).toEqual([sourceSha]);
});

test.each([
  [undefined, /apps\/vite\/package\.json.*package name/i],
  ['../invalid', /apps\/vite\/package\.json.*package name/i],
  ['@sample/api', /@sample\/api.*apps\/api\/package\.json.*apps\/vite\/package\.json/i]
])('rejects an unusable source package name %s', (name, error) => {
  manifest('vite', '0.0.0', { name });
  const sourceSha = commit('-m', 'refactor: update the frontend package');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(error);
});

test('uses staggered baselines, omits verified releases for every app, and retains a misleading title', () => {
  const first = change('apps/api/src/example.ts', 'fix: parse empty input');
  manifest('api', '0.0.1');
  write('apps/api/CHANGELOG.md', '# 0.0.1\n');
  const apiRelease = commit('-m', 'chore: release @sample/api:v0.0.1');
  tag('@sample/api-v0.0.1');

  const misleading = change('apps/vite/src/example.ts', 'chore: release @sample/vite:v8.0.0');
  manifest('nuxt', '0.1.0');
  const nuxtRelease = commit('-m', 'chore: release @sample/nuxt:v0.1.0');
  tag('@sample/nuxt-0.1.0');

  const release = readReleaseHistory({ cwd, sourceSha: nuxtRelease, onboardingSha });
  expect(release.apps['@sample/api'].commits.map(({ sha }) => sha)).toEqual([misleading]);
  expect(release.apps['@sample/nuxt'].commits).toEqual([]);

  const sourceSha = change('apps/api/src/example.ts', 'fix: validate new input');
  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });
  expect(history.apps['@sample/api']).toMatchObject({ baselineSha: apiRelease, currentVersion: '0.0.1' });
  expect(history.apps['@sample/api'].commits.map(({ sha }) => sha)).toEqual([misleading, sourceSha]);
  expect(history.apps['@sample/nuxt']).toMatchObject({ baselineSha: nuxtRelease, currentVersion: '0.1.0' });
  expect(history.apps['@sample/nuxt'].commits.map(({ sha }) => sha)).toEqual([sourceSha]);
  expect(history.apps['@sample/vite']).toMatchObject({ baselineSha: onboardingSha, currentVersion: '0.0.0' });
  expect(history.apps['@sample/vite'].commits.map(({ sha }) => sha)).toEqual([first, misleading, sourceSha]);
});

test('accepts a complete multi-app release with both tag spellings and needs no onboarding', () => {
  for (const app of apps) manifest(app, '0.1.0');
  const sourceSha = commit(
    '-m',
    'chore: release 3 apps\n\n@sample/api:v0.1.0\n@sample/nuxt:v0.1.0\n@sample/vite:v0.1.0'
  );
  tag('@sample/api-v0.1.0');
  tag('@sample/nuxt-0.1.0');
  tag('@sample/vite-0.1.0');

  const history = readReleaseHistory({ cwd, sourceSha });
  for (const app of apps) {
    expect(history.apps[`@sample/${app}`]).toEqual({
      packageName: `@sample/${app}`,
      baselineSha: sourceSha,
      currentVersion: '0.1.0',
      commits: []
    });
  }
});

test('uses the full scoped package name for hyphenated app tags', () => {
  manifest('worker', '0.0.0', { name: '@sample/api-v2-worker' });
  const onboarding = commit('-m', 'feat: add an API worker');
  manifest('worker', '1.2.3', { name: '@sample/api-v2-worker' });
  const releaseSha = commit('-m', 'chore: release 1 app\n\n@sample/api-v2-worker:v1.2.3');
  tag('@sample/api-v2-worker-1.2.3');

  const sourceSha = change('README.md', 'docs: document the worker');
  tag('@sample/api-notes');
  tag('@sample/api-v2-worker-tools-1.2.3');

  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha: onboarding });
  expect(history.apps['@sample/api']).toMatchObject({ baselineSha: onboarding, currentVersion: '0.0.0' });
  expect(history.apps['@sample/api-v2-worker']).toMatchObject({ baselineSha: releaseSha, currentVersion: '1.2.3' });
  expect(history.apps['@sample/api'].commits.map(({ sha }) => sha)).toEqual([sourceSha]);
});

test.each(['@sample/api-01.2.3', '@sample/api-1.2', '@sample/api-v1.2'])(
  'rejects the malformed release tag %s',
  (name) => {
    manifest('api', '1.2.3');
    const sourceSha = commit('-m', 'chore: release 1 app\n\n@sample/api:v1.2.3');
    tag(name);

    expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(`Unexpected release tag ${name}`);
  }
);

test('rejects both Git tag spellings on the same app release', () => {
  manifest('api', '1.2.3');
  const sourceSha = commit('-m', 'chore: release 1 app\n\n@sample/api:v1.2.3');
  tag('@sample/api-1.2.3');
  tag('@sample/api-v1.2.3');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow('Unexpected release tag');
});

test.each([
  ['count', 'chore: release 1 app\n\n@sample/api:v0.1.0\n@sample/vite:v0.1.0', /app count/i],
  ['plural', 'chore: release 2 app\n\n@sample/api:v0.1.0\n@sample/vite:v0.1.0', /app count/i],
  ['separator', 'chore: release 2 apps\n@sample/api:v0.1.0\n@sample/vite:v0.1.0', /blank line/i],
  ['duplicate', 'chore: release 2 apps\n\n@sample/api:v0.1.0\n@sample/api:v0.1.0', /duplicate/i],
  ['order', 'chore: release 2 apps\n\n@sample/vite:v0.1.0\n@sample/api:v0.1.0', /package-name order/i],
  ['extra text', 'chore: release 3 apps\n\n@sample/api:v0.1.0\n@sample/vite:v0.1.0\nNotes', /app version/i],
  ['extra separator', 'chore: release 3 apps\n\n@sample/api:v0.1.0\n\n@sample/vite:v0.1.0', /app version/i]
] as const)('rejects a multiline release with invalid %s', (_case, message, error) => {
  manifest('api', '0.1.0');
  manifest('vite', '0.1.0');
  const sourceSha = commit('-m', message);
  tag('@sample/api-v0.1.0');
  tag('@sample/vite-v0.1.0');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(error);
});

test('requires explicit onboarding for every app without a first-parent release', () => {
  manifest('api', '0.0.1');
  const sourceSha = commit('-m', 'chore: release @sample/api:v0.0.1');
  tag('@sample/api-v0.0.1');

  expect(() => readReleaseHistory({ cwd, sourceSha })).toThrow(/onboarding.*nuxt.*vite/i);
});

test('ignores releases on merged branches and rejects their commits as onboarding', () => {
  git('switch', '-c', 'topic');
  manifest('api', '0.0.1');
  const sideRelease = commit('-m', 'chore: release @sample/api:v0.0.1');
  tag('@sample/api-v0.0.1');
  git('switch', 'main');
  git('merge', '--no-ff', 'topic', '-m', 'feat: integrate the topic');
  const mergeSha = git('rev-parse', 'HEAD');

  expect(() => readReleaseHistory({ cwd, sourceSha: mergeSha, onboardingSha: sideRelease })).toThrow(
    new RegExp(`onboarding.*${sideRelease}.*first-parent.*${mergeSha}`, 'i')
  );
  expect(() => readReleaseHistory({ cwd, sourceSha: mergeSha, onboardingSha })).toThrow(
    /apps\/api\/package\.json.*0\.0\.0.*0\.0\.1/
  );

  manifest('api', '0.0.0');
  const sourceSha = commit('-m', 'fix: restore the first-parent version');
  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });
  expect(history.apps['@sample/api']).toMatchObject({ baselineSha: onboardingSha, currentVersion: '0.0.0' });
  expect(history.apps['@sample/api'].commits.map(({ sha }) => sha)).toEqual([mergeSha, sourceSha]);
  expect(history.apps['@sample/api'].commits[0]?.parentSha).toBe(onboardingSha);
});

test('rejects onboarding that is not an ancestor of the source', () => {
  git('switch', '-c', 'unmerged');
  const unrelated = change('README.md', 'docs: document the example');
  git('switch', 'main');
  const sourceSha = change('apps/vite/src/example.ts', 'fix: adjust the example');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha: unrelated })).toThrow(
    new RegExp(`onboarding.*${unrelated}.*first-parent.*${sourceSha}`, 'i')
  );
});

test('rejects an incomplete set of release tags', () => {
  manifest('api', '0.2.0');
  manifest('vite', '0.3.0');
  const sourceSha = commit('-m', 'chore: release @sample/api:v0.2.0, @sample/vite:v0.3.0');
  tag('@sample/api-v0.2.0');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(
    new RegExp(`${sourceSha}.*missing.*@sample/vite-0\\.3\\.0`, 'i')
  );
});

test('rejects a release tag for an app whose manifest the tagged commit removes', () => {
  git('rm', 'apps/api/package.json');
  const sourceSha = commit('-m', 'chore: release @sample/api:v0.2.0');
  tag('@sample/api-0.2.0');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(
    /@sample\/api.*no deployable app manifest/i
  );
});

test.each(['registry.example.test', 'Registry.example.test:5000', '[2001:DB8::1]', '[2001:DB8::1]:05000'])(
  'recognizes a release annotated with an image from %s',
  (host) => {
    manifest('api', '0.2.0');
    const sourceSha = commit('-m', 'chore: release 1 app\n\n@sample/api:v0.2.0');
    const name = '@sample/api-0.2.0';
    const image = { repository: `${host}/team/sample/api`, digest: `sha256:${digest}` };
    const annotation = formatReleaseTagAnnotation(image);
    expect(annotation).toBe(`Image: ${image.repository}@${image.digest}`);
    tag(name, annotation);

    expect(parseReleaseTagAnnotation(git('for-each-ref', '--format=%(contents)', `refs/tags/${name}`))).toEqual(image);
    const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });

    expect(history.apps['@sample/api']).toMatchObject({ baselineSha: sourceSha, currentVersion: '0.2.0' });
  }
);

test('recognizes a historical tag with an image annotation between release notes', () => {
  manifest('api', '0.2.0');
  const sourceSha = commit('-m', 'chore: release @sample/api:v0.2.0');
  const name = '@sample/api-v0.2.0';
  const image = { repository: 'registry/team/sample._-api', digest: `sha256:${digest}` };
  tag(name, `Release notes\n\nImage: ${image.repository}@${image.digest}\n\nSee the changelog for details.`);

  expect(parseReleaseTagAnnotation(git('for-each-ref', '--format=%(contents)', `refs/tags/${name}`))).toEqual(image);
  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });

  expect(history.apps['@sample/api']).toMatchObject({ baselineSha: sourceSha, currentVersion: '0.2.0' });
});

test.each([
  ['no image line', 'Release notes'],
  ['duplicate image lines', `${imageAnnotation}\n\n${imageAnnotation}`],
  ['an extra malformed image line', `${imageAnnotation}\n\nImage: missing`],
  ['an invalid IPv6 host', `Image: [2001:::1]/team/api@sha256:${digest}`],
  ['an invalid IPv6 port', `Image: [2001:DB8::1]:65536/team/api@sha256:${digest}`],
  ['an invalid repository path on IPv6', `Image: [2001:DB8::1]/team/a..b@sha256:${digest}`]
])('rejects an annotation with %s', (_case, annotation) => {
  manifest('api', '0.2.0');
  const sourceSha = commit('-m', 'chore: release 1 app\n\n@sample/api:v0.2.0');
  tag('@sample/api-0.2.0', annotation);

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(/must contain one Image:/);
});

test.each([
  'registry.example:0/team/api',
  'registry.example:65536/team/api',
  'registry..example/team/api',
  'registry.example/team/a._b',
  '[2001:DB8::1]/team/a..b'
])('refuses to format a release annotation with invalid repository %s', (repository) => {
  expect(() => formatReleaseTagAnnotation({ repository, digest: `sha256:${digest}` })).toThrow(
    /image repository and its sha256 digest/
  );
});

test.each([`sha256:${digest}\nRelease notes`, `sha256:${digest}\n`, `sha512:${digest}`, `sha256:${digest.slice(1)}`])(
  'refuses to format a release annotation with invalid digest %j',
  (invalidDigest) => {
    expect(() =>
      formatReleaseTagAnnotation({ repository: 'registry.example/team/api', digest: invalidDigest })
    ).toThrow(/image repository and its sha256 digest/);
  }
);

test.each([
  ['lightweight tag', () => git('tag', '@sample/api-0.2.0'), /@sample\/api-0\.2\.0.*annotated/i],
  [
    'missing digest',
    () => tag('@sample/api-v0.2.0', 'Image: registry.example.test/team/container:latest'),
    /@sample\/api-v0\.2\.0.*digest/i
  ],
  [
    'extra tag',
    () => {
      tag('@sample/api-v0.2.0');
      tag('@sample/vite-v0.2.0');
    },
    /unexpected.*@sample\/vite-v0\.2\.0/i
  ]
] as const)('rejects %s on a commit with otherwise release-only changes', (_name, tagRelease, error) => {
  manifest('api', '0.2.0');
  const sourceSha = commit('-m', 'chore: release @sample/api:v0.2.0');
  tagRelease();

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(error);
});

test('requires the release title and manifest versions to agree with the tags', () => {
  manifest('api', '0.3.0');
  const sourceSha = commit('-m', 'chore: release @sample/api:v0.2.0');
  tag('@sample/api-v0.2.0');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(
    /apps\/api\/package\.json.*0\.2\.0.*0\.3\.0/i
  );

  git('tag', '-d', '@sample/api-v0.2.0');
  const invalidTitle = change('README.md', 'docs: describe the sample');
  tag('@sample/nuxt-v1.0.0');
  expect(() => readReleaseHistory({ cwd, sourceSha: invalidTitle, onboardingSha })).toThrow(
    /title.*@sample\/nuxt-v1\.0\.0/i
  );
});

test('rejects a versioned and tagged commit with a non-version manifest edit', () => {
  manifest('api', '0.2.0', { dependencies: { sample: '1.0.0' } });
  const sourceSha = commit('-m', 'chore: release @sample/api:v0.2.0');
  tag('@sample/api-v0.2.0');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(
    /apps\/api\/package\.json.*only.*version/i
  );
});

test('detects a release manifest edit that changes conditional export priority', () => {
  manifest('api', '0.0.0', { exports: { '.': { default: './portable.js', node: './server.js' } } });
  const baseline = commit('-m', 'fix: prefer the portable entry');
  manifest('api', '0.2.0', { exports: { '.': { node: './server.js', default: './portable.js' } } });
  const sourceSha = commit('-m', 'chore: release @sample/api:v0.2.0');
  tag('@sample/api-v0.2.0');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha: baseline })).toThrow(
    /apps\/api\/package\.json.*only.*version/i
  );
});

test('rejects a versioned and tagged commit that changes source code', () => {
  manifest('api', '0.2.0');
  const sourceSha = change('apps/api/src/example.ts', 'chore: release @sample/api:v0.2.0');
  tag('@sample/api-v0.2.0');

  expect(() => readReleaseHistory({ cwd, sourceSha, onboardingSha })).toThrow(
    /unexpected.*apps\/api\/src\/example\.ts/i
  );
});

test('requires full local Git history even if the source commit is present', () => {
  const sourceSha = change('README.md', 'docs: describe the sample');
  git('clone', '--depth=1', `file://${cwd}`, join(directory, 'shallow'));

  expect(() => readReleaseHistory({ cwd: join(directory, 'shallow'), sourceSha, onboardingSha })).toThrow(
    /shallow.*history|history.*shallow/i
  );
});
