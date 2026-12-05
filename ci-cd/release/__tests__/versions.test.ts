import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { calculateReleaseVersions, mapReleaseImpact, readReleaseHistory } from '../../release.ts';
import { groupReleaseChanges } from '../versions.ts';

const backend = '@sample/backend';
const frontend = '@sample/frontend';
const shared = '@sample/shared';
const backendFile = 'apps/queue-runner/src/worker.ts';
const frontendFile = 'apps/front-office/src/view.ts';
const sharedFile = 'packages/shared/src/index.ts';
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

const write = (path: string, content: string) => {
  const file = join(cwd, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const manifest = (dir: string, name: string, version = '0.0.0', dependencies = {}) =>
  write(`${dir}/package.json`, JSON.stringify({ name, version, private: true, dependencies }));

const commit = (message: string) => {
  git('add', '.');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};

const versions = (sourceSha: string) => {
  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });
  return calculateReleaseVersions({ cwd, history, impact: mapReleaseImpact({ cwd, history }) });
};

const appReason = (path: string) => [{ kind: 'app', path }];

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'release-versions-'));
  git('init', '-qb', 'main');
  write('pnpm-workspace.yaml', 'packages: [apps/*, packages/*]\n');
  manifest('apps/queue-runner', backend, '0.0.0', { [shared]: 'workspace:*' });
  manifest('apps/front-office', frontend, '0.0.0', { [shared]: 'workspace:*' });
  manifest('packages/shared', shared);
  onboardingSha = commit('build: establish a workspace');
});

afterEach(() => rmSync(cwd, { recursive: true, force: true }));

test('uses the commitlint type policy at each affected commit and ignores working tree edits', async () => {
  const policy = (types: string[]) =>
    JSON.stringify({ extends: ['@commitlint/config-conventional'], rules: { 'type-enum': [2, 'always', types] } });
  write('.commitlintrc.json', policy(['maintain']));
  write(backendFile, 'handle expired jobs');
  const first = commit('maintain: handle expired jobs');
  write('.commitlintrc.json', policy(['fix']));
  write(backendFile, 'retry failed jobs');
  const sourceSha = commit('fix: retry failed jobs');
  write('.commitlintrc.json', '{\n');

  const [app] = await versions(sourceSha);
  expect(app.bump).toBe('patch');
  expect(app.contributions.map(({ sha }) => sha)).toEqual([first, sourceSha]);
});

test('rejects a historical commitlint extension managed by the checkout', async () => {
  write('.commitlintrc.json', JSON.stringify({ extends: ['./commitlint-custom.cjs'] }));
  write('commitlint-custom.cjs', 'throw new Error("This module must never be loaded.");');
  write(backendFile, 'handle expired jobs');
  const sourceSha = commit('fix: handle expired jobs');

  await expect(versions(sourceSha)).rejects.toThrow(/\.commitlintrc\.json.*only.*@commitlint\/config-conventional/i);
});

test('honors the historical Angular parser and its restriction on breaking headers', async () => {
  write('.commitlintrc.json', JSON.stringify({ extends: ['@commitlint/config-angular'] }));
  write(backendFile, 'remove the legacy handler');
  const footer = commit('feat: remove the legacy handler\n\nBREAKING CHANGE: remove the queue fallback');
  await expect(versions(footer)).resolves.toEqual([expect.objectContaining({ bump: 'major' })]);

  write(backendFile, 'remove the legacy queue');
  const bang = commit('feat!: remove the legacy queue');
  await expect(versions(bang)).rejects.toThrow(/use a BREAKING CHANGE footer/);
});

test.each([
  { rule: [2, 'always'], subject: 'feat!: remove deprecated fields', bump: 'major', proposedVersion: '1.0.0' },
  { rule: [0], subject: 'fix(queue-runner)!: change the job format', bump: 'major', proposedVersion: '1.0.0' },
  { rule: [0], subject: 'feat: document the status!: queued', bump: 'minor', proposedVersion: '0.1.0' }
])(
  'classifies a historical Angular header $subject with subject-exclamation-mark set to $rule',
  async ({ rule, subject, bump, proposedVersion }) => {
    write(
      '.commitlintrc.json',
      JSON.stringify({ extends: ['@commitlint/config-angular'], rules: { 'subject-exclamation-mark': rule } })
    );
    write(backendFile, 'changed worker');
    const sha = commit(subject);

    await expect(versions(sha)).resolves.toEqual([
      expect.objectContaining({
        packageName: backend,
        bump,
        proposedVersion,
        contributions: [{ sha, subject, reasons: appReason(backendFile) }]
      })
    ]);
  }
);

test('requires a historical Angular breaking header when configured to always use the marker', async () => {
  write(
    '.commitlintrc.json',
    JSON.stringify({ extends: ['@commitlint/config-angular'], rules: { 'subject-exclamation-mark': [2, 'always'] } })
  );
  write(backendFile, 'changed worker');
  const sha = commit('fix: document the status!: queued');

  await expect(versions(sha)).rejects.toThrow(/expected a breaking change marker/);
});

test('calculates first patch and minor versions independently from a direct push with misleading scopes', async () => {
  write(backendFile, 'first backend change');
  const fix = 'fix(front-office): handle an empty job';
  const fixSha = commit(fix);
  write(frontendFile, 'first frontend change');
  const feature = 'feat(queue-runner): add a job view';
  const featureSha = commit(feature);

  expect(await versions(featureSha)).toEqual([
    {
      packageName: backend,
      baselineSha: onboardingSha,
      currentVersion: '0.0.0',
      proposedVersion: '0.0.1',
      bump: 'patch',
      contributions: [{ sha: fixSha, subject: fix, reasons: appReason(backendFile) }]
    },
    {
      packageName: frontend,
      baselineSha: onboardingSha,
      currentVersion: '0.0.0',
      proposedVersion: '0.1.0',
      bump: 'minor',
      contributions: [{ sha: featureSha, subject: feature, reasons: appReason(frontendFile) }]
    }
  ]);
});

test('gives Changesets one ordered input per affected app with its highest bump', async () => {
  write(sharedFile, 'correct job status');
  const fix = 'fix: correct job status';
  const fixSha = commit(fix);
  write(backendFile, 'retry an empty job');
  const feature = 'feat: retry empty jobs';
  const sourceSha = commit(feature);

  expect(await versions(sourceSha)).toEqual([
    {
      packageName: backend,
      baselineSha: onboardingSha,
      currentVersion: '0.0.0',
      proposedVersion: '0.1.0',
      bump: 'minor',
      contributions: [
        {
          sha: fixSha,
          subject: fix,
          reasons: [{ kind: 'dependency', path: sharedFile, dependencyPath: [backend, shared] }]
        },
        { sha: sourceSha, subject: feature, reasons: appReason(backendFile) }
      ]
    },
    {
      packageName: frontend,
      baselineSha: onboardingSha,
      currentVersion: '0.0.0',
      proposedVersion: '0.0.1',
      bump: 'patch',
      contributions: [
        {
          sha: fixSha,
          subject: fix,
          reasons: [{ kind: 'dependency', path: sharedFile, dependencyPath: [frontend, shared] }]
        }
      ]
    }
  ]);
  const history = readReleaseHistory({ cwd, sourceSha, onboardingSha });
  const grouped = () => groupReleaseChanges({ cwd, history, impact: mapReleaseImpact({ cwd, history }) });
  const inputs = (await grouped()).map(({ changeset }) => changeset);
  expect(inputs).toEqual([
    {
      id: expect.stringMatching(/^release-[a-f0-9]{64}$/),
      summary: `${fix}\n\n${feature}`,
      releases: [{ name: backend, type: 'minor' }]
    },
    { id: expect.stringMatching(/^release-[a-f0-9]{64}$/), summary: fix, releases: [{ name: frontend, type: 'patch' }] }
  ]);
  expect(new Set(inputs.map(({ id }) => id)).size).toBe(2);

  expect((await grouped()).map(({ changeset }) => changeset)).toEqual(inputs);
});

test('lets a breaking footer win over a feature and fix and retains all contributing commits', async () => {
  write(backendFile, 'fixed');
  const fix = commit('fix: handle an empty job');
  write(backendFile, 'new feature');
  const feature = commit('feat: add a job status');
  write(backendFile, 'smaller payload');
  const breaking = 'perf(queue-runner): reduce the job payload';
  const majorSha = commit(`${breaking}\n\nThe worker handles jobs locally.\n\nBREAKING CHANGE: remove job metadata`);
  write(backendFile, 'fixed again');
  const latestFix = commit('fix: validate job status');

  const result = await versions(latestFix);
  expect(result).toEqual([
    expect.objectContaining({ packageName: backend, currentVersion: '0.0.0', proposedVersion: '1.0.0', bump: 'major' })
  ]);
  expect(result[0].contributions).toHaveLength(4);
  expect(result[0].contributions.map(({ sha }) => sha)).toEqual([fix, feature, majorSha, latestFix]);
  expect(result[0].contributions[2]).toEqual({ sha: majorSha, subject: breaking, reasons: appReason(backendFile) });
});

test('counts the squash commit once for each affected app and uses its message', async () => {
  git('switch', '-qc', 'fixture');
  write(sharedFile, 'first implementation');
  commit('fix: handle missing data');
  write(sharedFile, 'final implementation');
  commit('build: simplify the implementation');
  git('switch', '-q', 'main');
  git('merge', '--squash', 'fixture');
  const subject = 'feat: expose job status';
  const sha = commit(subject);

  const result = await versions(sha);
  expect(result).toEqual(
    [backend, frontend].map((packageName) =>
      expect.objectContaining({
        packageName,
        bump: 'minor',
        contributions: [
          { sha, subject, reasons: [{ kind: 'dependency', path: sharedFile, dependencyPath: [packageName, shared] }] }
        ]
      })
    )
  );
});

test('skips features, unparseable messages and unverified release titles with no image impact', async () => {
  write('README.md', 'new guide');
  const feature = commit('feat: describe the new job API');
  write('README.md', 'updated guide');
  const unparseable = commit('Correct the example.');
  write('README.md', 'new release notes');
  const inline = commit(`chore: release ${backend}:v1.0.0`);
  write('README.md', 'updated release notes');
  const sourceSha = commit(`chore: release 1 app\n\n${backend}:v1.0.0`);

  expect(await versions(feature)).toEqual([]);
  expect(await versions(unparseable)).toEqual([]);
  expect(await versions(inline)).toEqual([]);
  expect(await versions(sourceSha)).toEqual([]);
});

test('uses staggered baselines and skips commits only affecting apps that already released them', async () => {
  write(sharedFile, 'new feature');
  const feature = commit('feat: expose job status');
  write(backendFile, 'released backend change');
  commit('Import an old worker.');
  manifest('apps/queue-runner', backend, '0.2.0', { [shared]: 'workspace:*' });
  const releaseSha = commit(`chore: release ${backend}:v0.2.0`);
  git('tag', '-am', `Image: registry.example.test/team/worker@sha256:${'a'.repeat(64)}`, `${backend}-v0.2.0`);
  write(sharedFile, 'fix the feature');
  const latest = commit('refactor: simplify the shared adapter');

  expect(await versions(latest)).toEqual([
    expect.objectContaining({
      packageName: backend,
      baselineSha: releaseSha,
      currentVersion: '0.2.0',
      proposedVersion: '0.2.1',
      bump: 'patch',
      contributions: [expect.objectContaining({ sha: latest })]
    }),
    expect.objectContaining({
      packageName: frontend,
      baselineSha: onboardingSha,
      currentVersion: '0.0.0',
      proposedVersion: '0.1.0',
      bump: 'minor',
      contributions: [expect.objectContaining({ sha: feature }), expect.objectContaining({ sha: latest })]
    })
  ]);
});

test.each([
  ['Change the worker.', 'expected a Conventional Commits header'],
  ['fix: ', 'expected a Conventional Commits header'],
  ['Revert "feat: add a job action"', 'expected a Conventional Commits header'],
  [`chore: release 1 app\n${backend}:v1.0.0`, 'release title requires verified release evidence'],
  ['unknown: update the worker\n\nBREAKING CHANGE: remove metadata', 'unsupported commit type "unknown"']
])('fails with the commit and app context for an image change with message %j', async (message, detail) => {
  write(backendFile, 'changed worker');
  const sha = commit(message);

  await expect(versions(sha)).rejects.toThrow(`Commit ${sha} affects ${backend}: ${detail}`);
});

test.each(['fix(queue-runner)!: update the worker', 'feat!: change the job format'])(
  'counts an image-affecting breaking header as a major bump for %j',
  async (subject) => {
    write(backendFile, 'changed worker');
    const sha = commit(subject);

    expect(await versions(sha)).toEqual([
      expect.objectContaining({
        packageName: backend,
        bump: 'major',
        proposedVersion: '1.0.0',
        contributions: [{ sha, subject, reasons: appReason(backendFile) }]
      })
    ]);
  }
);

test('counts a stock Git revert as a patch when it changes an image', async () => {
  write(backendFile, 'new job action');
  const feature = 'feat: add a job action';
  onboardingSha = commit(feature);
  git('-c', 'revert.reference=false', 'revert', '--no-edit', onboardingSha);
  const sha = git('rev-parse', 'HEAD');

  expect(await versions(sha)).toEqual([
    expect.objectContaining({
      packageName: backend,
      bump: 'patch',
      proposedVersion: '0.0.1',
      contributions: [{ sha, subject: `Revert "${feature}"`, reasons: appReason(backendFile) }]
    })
  ]);
});

test('treats other recognized image-affecting types as patch changes', async () => {
  const types = ['build', 'chore', 'ci', 'docs', 'fix', 'perf', 'refactor', 'revert', 'style', 'test'];
  const shas = types.map((type) => {
    write(backendFile, type);
    return commit(`${type}: update the worker`);
  });

  const result = await versions(shas.at(-1)!);
  expect(result).toEqual([expect.objectContaining({ packageName: backend, bump: 'patch', proposedVersion: '0.0.1' })]);
  expect(result[0].contributions.map(({ sha }) => sha)).toEqual(shas);
});

test('counts routine release maintenance with a version reference as a patch', async () => {
  write(backendFile, 'updated maintenance configuration');
  const subject = `chore: release notes for ${backend}:v1.0.0`;
  const sha = commit(subject);

  expect(await versions(sha)).toEqual([
    expect.objectContaining({
      packageName: backend,
      bump: 'patch',
      contributions: [{ sha, subject, reasons: appReason(backendFile) }]
    })
  ]);
});

test('reports version arithmetic that would exceed the SemVer library’s numeric range', async () => {
  const version = `0.0.${Number.MAX_SAFE_INTEGER}`;
  manifest('apps/queue-runner', backend, version, { [shared]: 'workspace:*' });
  onboardingSha = commit('build: establish a version baseline');
  write(backendFile, 'changed worker');
  const sourceSha = commit('fix: validate job status');

  await expect(versions(sourceSha)).rejects.toThrow(
    `Could not apply a patch bump to ${backend} at ${onboardingSha} from version ${version}.`
  );
});
