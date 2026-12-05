import { execFileSync, spawnSync } from 'node:child_process';
import {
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
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import * as release from '../../release.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const backend = '@sample/backend';
const frontend = '@sample/frontend';
const shared = '@sample/shared';
const backendManifest = 'apps/queue-runner/package.json';
const frontendManifest = 'apps/front-office/package.json';
const backendFile = 'apps/queue-runner/src/worker.ts';
const sharedFile = 'packages/shared/src/index.ts';
const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
let cwd: string;
let onboardingSha: string;

const gitOutput = (...args: string[]) =>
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
      'tag.gpgSign=false',
      ...args
    ],
    { cwd, encoding: 'utf8', env: gitEnvironment, stdio: ['ignore', 'pipe', 'pipe'] }
  );

const git = (...args: string[]) => gitOutput(...args).trim();

const write = (path: string, content: string) => {
  const file = join(cwd, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};

const manifest = (path: string, name: string, version = '0.0.0', dependencies = {}) =>
  write(path, JSON.stringify({ name, version, private: true, dependencies }));

const commit = (message: string) => {
  git('add', '.');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};

const run = (...args: string[]) =>
  spawnSync(join(root, 'node_modules/.bin/vpx'), ['--silent', join(root, 'ci-cd/release.ts'), ...args], {
    cwd,
    encoding: 'utf8',
    env: gitEnvironment
  });

const runHook = (message: string) => {
  write('message', `${message}\n`);
  return spawnSync(join(root, '.vite-hooks/commit-msg'), [join(cwd, 'message')], {
    cwd: root,
    encoding: 'utf8',
    env: { ...gitEnvironment, PATH: [join(root, 'node_modules/.bin'), gitEnvironment.PATH].join(delimiter) }
  });
};

const readPlan = (result: ReturnType<typeof run>) => {
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
};

const noReleaseApp = (packageName: string, baselineSha: string, currentVersion: string) => ({
  packageName,
  baselineSha,
  currentVersion,
  proposedVersion: null,
  bump: null,
  contributions: []
});

const candidateFixture = () => {
  write('package.json', JSON.stringify({ name: 'sample-workspace', private: true }));
  write('.gitignore', 'node_modules/\n');
  write('.changeset/README.md', 'Release notes live here.\n');
  write(
    '.changeset/config.json',
    JSON.stringify({
      baseBranch: 'main',
      changelog: '@changesets/cli/changelog',
      privatePackages: { version: true, tag: false },
      commit: false
    })
  );
  write('pnpm-lock.yaml', 'lockfileVersion: 9.0\n');
  onboardingSha = commit('build: configure release tools');
  for (const dependency of ['@changesets/cli', 'vite-plus']) {
    const target = join(cwd, 'node_modules', dependency);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(root, 'node_modules', dependency), target, 'dir');
  }
  write(backendFile, 'validate incoming jobs');
  write('apps/front-office/src/index.ts', 'list pending jobs');
  git('tag', 'onboarding', onboardingSha);
  return commit('feat: show job status');
};

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'release-plan-'));
  git('init', '-qb', 'main');
  write('pnpm-workspace.yaml', 'packages: [apps/*, packages/*]\n');
  manifest(backendManifest, backend);
  manifest(frontendManifest, frontend, '0.0.0', { [shared]: 'workspace:*' });
  manifest('packages/shared/package.json', shared);
  manifest('apps/front-office-e2e/package.json', '@sample/end-to-end');
  onboardingSha = commit('build: establish a workspace');
});

afterEach(() => rmSync(cwd, { recursive: true, force: true }));

test('the commit-msg hook accepts a 77-character release title', () => {
  const title = 'chore: release @sample/api:v1.0.0, @sample/site:v1.0.0, @sample/worker:v1.0.0';
  expect(title).toHaveLength(77);
  const result = runHook(title);

  expect(result.status, result.stderr || result.stdout).toBe(0);
});

test('the commit-msg hook accepts the planned message for a large release', () => {
  const services = Array.from({ length: 12 }, (_, index) => `worker-${String(index).padStart(2, '0')}`);
  for (const service of services) manifest(`apps/${service}/package.json`, `@sample/${service}`);
  const sourceSha = commit('feat: introduce queue workers');
  const plan = readPlan(run('--onboarding-sha', onboardingSha, '--source-sha', sourceSha));
  const subject = 'chore: release 12 apps';
  const entries = services.map((service) => `@sample/${service}:v0.1.0`);
  expect(`chore: release ${entries.join(', ')}`.length).toBeGreaterThan(100);
  expect(plan.releaseCommitSubject).toBe(subject);
  expect(plan.releaseCommitMessage).toBe(`${subject}\n\n${entries.join('\n')}`);
  const result = runHook(plan.releaseCommitMessage);

  expect(result.status, result.stderr || result.stdout).toBe(0);
});

test('the commit-msg hook rejects an unknown commit type', () => {
  const result = runHook('unknown: update the worker');

  expect(result.status).toBe(1);
  expect(result.stdout).toContain('type-enum');
});

test('plans exact versions, subjects, reasons and ordered release refs across direct mixed changes', () => {
  write(backendFile, 'validate incoming jobs');
  const fix = 'fix(frontend): reject empty jobs';
  const fixSha = commit(fix);
  write(sharedFile, 'add job status');
  write('apps/front-office-e2e/test.ts', 'check job status');
  write('README.md', 'describe job status');
  const feature = 'feat(backend): show job status';
  const featureSha = commit(feature);
  write('README.md', 'clarify the new guide');
  commit('feat: clarify the status guide');

  const args = ['--onboarding-sha', onboardingSha, '--source-sha', featureSha];
  const result = run(...args);
  expect(readPlan(result)).toEqual({
    sourceSha: featureSha,
    status: 'release',
    apps: [
      {
        packageName: backend,
        baselineSha: onboardingSha,
        currentVersion: '0.0.0',
        proposedVersion: '0.0.1',
        bump: 'patch',
        contributions: [{ sha: fixSha, subject: fix, reasons: [{ kind: 'app', path: backendFile }] }]
      },
      {
        packageName: frontend,
        baselineSha: onboardingSha,
        currentVersion: '0.0.0',
        proposedVersion: '0.1.0',
        bump: 'minor',
        contributions: [
          {
            sha: featureSha,
            subject: feature,
            reasons: [{ kind: 'dependency', path: sharedFile, dependencyPath: [frontend, shared] }]
          }
        ]
      }
    ],
    releaseCommitSubject: 'chore: release 2 apps',
    releaseCommitMessage: `chore: release 2 apps\n\n${backend}:v0.0.1\n${frontend}:v0.1.0`,
    gitTags: [`${backend}-0.0.1`, `${frontend}-0.1.0`]
  });
  expect(result.stderr).toContain(featureSha);
  expect(result.stderr).toContain(backend);
  expect(result.stderr).toContain(frontend);
  expect(result.stderr.split('\n').filter((line) => /^(Starting|Completed)/.test(line))).toEqual([
    `Starting release history for ${featureSha}.`,
    `Completed release history for ${featureSha} (${backend}, ${frontend}).`,
    `Starting image impact for ${featureSha}.`,
    `Completed image impact for ${featureSha} (${backend}, ${frontend}).`,
    `Starting release version calculation for ${featureSha}.`,
    `Completed release version calculation for ${featureSha} (${backend}, ${frontend}).`
  ]);
  expect(run(...args).stdout).toBe(result.stdout);
});

test('prepares a clean verified Git candidate with an exact message, parent, tree and repeatable SHA', () => {
  const sourceSha = candidateFixture();
  const args = ['--onboarding-sha', onboardingSha, '--source-sha', sourceSha];
  const tags = git('show-ref', '--tags');
  const { releaseCommitSubject, releaseCommitMessage, gitTags } = readPlan(run(...args));
  expect(gitTags).toEqual([`${backend}-0.1.0`, `${frontend}-0.1.0`]);
  expect(git('rev-parse', 'HEAD')).toBe(sourceSha);
  expect(git('status', '--porcelain=v1')).toBe('');

  const result = run('--prepare', ...args);
  const candidate = readPlan(result);
  const { candidateSha, apps } = candidate;
  expect(candidate).toEqual({
    status: 'release',
    preparationDir: realpathSync(cwd),
    sourceSha,
    candidateSha: expect.stringMatching(/^[0-9a-f]{40}$/),
    releaseCommitSubject,
    releaseCommitMessage,
    gitTags,
    apps: [
      { packageName: backend, directory: 'apps/queue-runner', version: '0.1.0' },
      { packageName: frontend, directory: 'apps/front-office', version: '0.1.0' }
    ]
  });
  expect(result.stderr).toContain(`Completed candidate commit for ${sourceSha}`);
  expect(git('rev-list', '--parents', '-n1', candidateSha)).toBe(`${candidateSha} ${sourceSha}`);
  expect(gitOutput('cat-file', 'commit', candidateSha).split('\n\n').slice(1).join('\n\n')).toBe(
    `${releaseCommitMessage}\n`
  );
  expect(git('diff-tree', '--no-commit-id', '-r', '--name-only', candidateSha).split('\n')).toEqual([
    'apps/front-office/CHANGELOG.md',
    frontendManifest,
    'apps/queue-runner/CHANGELOG.md',
    backendManifest
  ]);
  for (const { packageName, directory, version } of apps) {
    expect(git('cat-file', '-t', `${candidateSha}:${directory}`)).toBe('tree');
    expect(JSON.parse(git('show', `${candidateSha}:${directory}/package.json`))).toMatchObject({
      name: packageName,
      version
    });
    expect(git('show', `${candidateSha}:${directory}/CHANGELOG.md`)).toContain('feat: show job status');
  }
  expect(git('rev-parse', 'HEAD')).toBe(candidateSha);
  expect(git('status', '--porcelain=v1', '--untracked-files=all')).toBe('');
  expect(git('show-ref', '--tags')).toBe(tags);

  git('checkout', '--detach', sourceSha);
  git('branch', '-f', 'main', sourceSha);
  execFileSync('git', ['config', 'i18n.commitEncoding', 'ISO-8859-1'], { cwd, env: gitEnvironment });
  execFileSync('git', ['config', 'commit.gpgsign', 'true'], { cwd, env: gitEnvironment });
  const retry = run('--prepare', '--source-ref', 'refs/heads/main', ...args);
  expect(readPlan(retry)).toEqual(candidate);
  expect(git('rev-parse', 'HEAD')).toBe(candidateSha);
  expect(git('rev-parse', 'main')).toBe(sourceSha);
  expect(git('show-ref', '--tags')).toBe(tags);
  expect(git('status', '--porcelain=v1', '--untracked-files=all')).toBe('');
}, 20_000);

test.each([
  {
    hook: 'pre-commit',
    script: `printf '\\n' >> ${backendManifest}\ngit add -- ${backendManifest}`,
    error: 'The commit hooks changed the verified candidate index.'
  },
  {
    hook: 'pre-commit',
    script: `printf '\\nhidden worktree change\\n' >> ${backendFile}\ngit update-index --assume-unchanged -- ${backendFile}`,
    error: 'The candidate checkout changed after verification.'
  },
  {
    hook: 'commit-msg',
    script: 'git switch -c hook-branch',
    error: 'The release checkout switched branches during candidate creation.'
  },
  {
    hook: 'commit-msg',
    script: `printf '\\nchanged by hook\\n' >> "$1"`,
    error: 'The commit hooks changed the planned release message.'
  }
])(
  'produces no candidate for a hook mutation with error $error',
  ({ hook, script, error }) => {
    const sourceSha = candidateFixture();
    const tags = git('show-ref', '--tags');
    git('config', 'core.hooksPath', join(cwd, '.git', 'hooks'));
    writeFileSync(join(cwd, '.git', 'hooks', hook), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

    const result = run('--prepare', '--onboarding-sha', onboardingSha, '--source-sha', sourceSha);

    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Release preparation failed during candidate commit');
    expect(result.stderr).toContain(error);
    expect(git('rev-parse', 'HEAD')).toBe(sourceSha);
    expect(git('show-ref', '--tags')).toBe(tags);
  },
  10_000
);

test('produces no candidate when Git stages different bytes than Changesets produced', () => {
  candidateFixture();
  write('.gitattributes', `${backendManifest} filter=release-fixture\n`);
  const sourceSha = commit('chore: configure the fixture clean filter');
  execFileSync('git', ['config', 'filter.release-fixture.clean', 'sed s/0.1.0/9.9.9/'], { cwd, env: gitEnvironment });

  const result = run('--prepare', '--onboarding-sha', onboardingSha, '--source-sha', sourceSha);

  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('Release preparation failed during candidate commit');
  expect(result.stderr).toContain(`The staged candidate changed the verified content or mode of "${backendManifest}".`);
  expect(git('rev-parse', 'HEAD')).toBe(sourceSha);
}, 10_000);

test('writes deterministic Changesets input per affected package in the preparation checkout', async () => {
  manifest(backendManifest, backend, '0.0.0', { [shared]: 'workspace:*' });
  const baselineSha = commit('build: share the status input');
  write(sharedFile, 'correct the shared job status');
  const sharedFix = 'fix: correct the shared job status';
  commit(sharedFix);
  write(backendFile, 'add job retries');
  const backendFeature = 'feat: add job retries';
  const sourceSha = commit(backendFeature);
  const plan = await release.createReleasePlan({ cwd, sourceSha, onboardingSha: baselineSha });

  const preparationDir = mkdtempSync(join(tmpdir(), 'release-inputs-'));
  try {
    const changesetDir = join(preparationDir, '.changeset');
    mkdirSync(changesetDir);
    release.writeReleaseChangesets({ plan, preparationDir });

    expect(
      Object.fromEntries(
        readdirSync(changesetDir).map((file) => [file, readFileSync(join(changesetDir, file), 'utf8')])
      )
    ).toEqual({
      'release-%40sample%2Fbackend.md': `---\n"${backend}": minor\n---\n\n${sharedFix}\n\n${backendFeature}\n`,
      'release-%40sample%2Ffrontend.md': `---\n"${frontend}": patch\n---\n\n${sharedFix}\n`
    });
    expect(() => release.writeReleaseChangesets({ plan, preparationDir })).not.toThrow();
    expect(existsSync(join(cwd, '.changeset'))).toBe(false);
  } finally {
    rmSync(preparationDir, { recursive: true, force: true });
  }
});

test('preserves existing Changesets input and writes nothing when a later file conflicts', async () => {
  write('.dockerignore', '*.tmp\n');
  const sourceSha = commit('build: exclude temporary files');
  const plan = await release.createReleasePlan({ cwd, sourceSha, onboardingSha });

  const preparationDir = mkdtempSync(join(tmpdir(), 'release-inputs-'));
  try {
    const changesetDir = join(preparationDir, '.changeset');
    const conflictingFile = 'release-%40sample%2Ffrontend.md';
    const existing = `---\n"${frontend}": minor\n---\n\nfeat: show job counts\n`;
    mkdirSync(changesetDir);
    writeFileSync(join(changesetDir, conflictingFile), existing);

    expect(() => release.writeReleaseChangesets({ plan, preparationDir })).toThrow(conflictingFile);
    expect(readdirSync(changesetDir)).toEqual([conflictingFile]);
    expect(readFileSync(join(changesetDir, conflictingFile), 'utf8')).toBe(existing);
  } finally {
    rmSync(preparationDir, { recursive: true, force: true });
  }
});

test('writes no Changesets input when the plan has no release', async () => {
  const plan = await release.createReleasePlan({ cwd, sourceSha: onboardingSha, onboardingSha });

  release.writeReleaseChangesets({ plan, preparationDir: cwd });

  expect(existsSync(join(cwd, '.changeset'))).toBe(false);
});

test('counts a squash once, recognizes the exact planned release and plans a later user fix', () => {
  git('switch', '-qc', 'feature');
  write(backendFile, 'first jobs draft');
  commit('refactor: sketch the job handler');
  write(backendFile, 'final jobs logic');
  write(sharedFile, 'new frontend data');
  commit('build: finish the job handler');
  git('switch', '-q', 'main');
  git('merge', '--squash', 'feature');
  const subject = 'feat: show job information';
  const squashSha = commit(subject);

  const proposal = readPlan(run('--onboarding-sha', onboardingSha));
  expect(proposal.sourceSha).toBe(squashSha);
  for (const app of proposal.apps) {
    expect(app.contributions).toEqual([expect.objectContaining({ sha: squashSha, subject })]);
  }
  manifest(backendManifest, backend, '0.1.0');
  manifest(frontendManifest, frontend, '0.1.0', { [shared]: 'workspace:*' });
  const releaseSha = commit(proposal.releaseCommitMessage);
  for (const tag of proposal.gitTags) {
    git('tag', '-am', `Image: registry.example.test/team/image@sha256:${'a'.repeat(64)}`, tag);
  }

  expect(readPlan(run())).toEqual({
    sourceSha: releaseSha,
    status: 'no-release',
    apps: [noReleaseApp(backend, releaseSha, '0.1.0'), noReleaseApp(frontend, releaseSha, '0.1.0')],
    releaseCommitSubject: null,
    releaseCommitMessage: null,
    gitTags: []
  });

  write(backendFile, 'correct jobs logic');
  const fix = 'fix: correct job information';
  const sourceSha = commit(fix);
  expect(readPlan(run())).toEqual({
    sourceSha,
    status: 'release',
    apps: [
      {
        packageName: backend,
        baselineSha: releaseSha,
        currentVersion: '0.1.0',
        proposedVersion: '0.1.1',
        bump: 'patch',
        contributions: [{ sha: sourceSha, subject: fix, reasons: [{ kind: 'app', path: backendFile }] }]
      },
      noReleaseApp(frontend, releaseSha, '0.1.0')
    ],
    releaseCommitSubject: 'chore: release 1 app',
    releaseCommitMessage: `chore: release 1 app\n\n${backend}:v0.1.1`,
    gitTags: [`${backend}-0.1.1`]
  });
});

test('preserves refs, the index and a dirty checkout on a no-release preview', () => {
  write('README.md', 'draft documentation');
  write('apps/front-office-e2e/test.ts', 'check status');
  const sourceSha = commit('feat: document and test the service');
  manifest(backendManifest, '@sample/staged', '9.9.9');
  git('add', backendManifest);
  manifest(backendManifest, '@sample/local', '8.8.8');
  write('untracked.txt', 'local notes');
  const snapshot = () => ({
    refs: git('show-ref'),
    head: readFileSync(join(cwd, '.git/HEAD')),
    index: readFileSync(join(cwd, '.git/index')),
    worktree: git('-c', 'core.fsmonitor=false', '--no-optional-locks', 'status', '--porcelain=v1'),
    diff: git('diff'),
    backend: readFileSync(join(cwd, backendManifest)),
    frontend: readFileSync(join(cwd, frontendManifest)),
    untracked: readFileSync(join(cwd, 'untracked.txt'))
  });
  const before = snapshot();

  for (const mode of [[], ['--prepare']]) {
    expect(readPlan(run(...mode, '--onboarding-sha', onboardingSha))).toEqual({
      sourceSha,
      status: 'no-release',
      apps: [noReleaseApp(backend, onboardingSha, '0.0.0'), noReleaseApp(frontend, onboardingSha, '0.0.0')],
      releaseCommitSubject: null,
      releaseCommitMessage: null,
      gitTags: []
    });
    expect(snapshot()).toEqual(before);
  }
});

test('fails without planner JSON for an invalid source or missing onboarding', () => {
  for (const [args, error] of [
    [['--source-sha', 'main'], 'Provide a full commit SHA for source'],
    [[], 'Supply an explicit onboarding SHA']
  ] as const) {
    const result = run(...args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain(error);
    expect(result.stderr).toContain('Release planning failed during release history');
  }
});

test.each([
  ['inline', `chore: release ${backend}:v0.0.1`],
  ['multiline', `chore: release 1 app\n\n${backend}:v0.0.1`]
])('the Vite+ preview requires verified tags for the same %s release commit', (_name, message) => {
  manifest(backendManifest, backend, '0.0.1');
  const sourceSha = commit(message);
  const preview = () =>
    spawnSync(join(root, 'node_modules/.bin/vp'), ['run', 'ci-cd:plan', '--onboarding-sha', onboardingSha], {
      cwd: root,
      encoding: 'utf8',
      env: { ...gitEnvironment, GIT_DIR: join(cwd, '.git'), GIT_WORK_TREE: cwd }
    });
  const tag = `${backend}-v0.0.1`;
  const annotation = `Image: registry.example.test/team/worker@sha256:${'a'.repeat(64)}`;
  git('tag', '-am', annotation, tag);
  for (const result of [preview(), preview()]) {
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(`Release plan complete for ${sourceSha}`);
    expect(JSON.parse(result.stdout.slice(result.stdout.indexOf('\n') + 1))).toEqual({
      sourceSha,
      status: 'no-release',
      apps: [noReleaseApp(backend, sourceSha, '0.0.1'), noReleaseApp(frontend, onboardingSha, '0.0.0')],
      releaseCommitSubject: null,
      releaseCommitMessage: null,
      gitTags: []
    });
  }

  git('tag', '-d', tag);
  const untagged = preview();
  expect(untagged.status, untagged.stderr).toBe(1);
  expect(untagged.stderr).toContain(
    `Commit ${sourceSha} affects ${backend}: release title requires verified release evidence`
  );
  expect(untagged.stdout).not.toContain('"sourceSha"');
});
