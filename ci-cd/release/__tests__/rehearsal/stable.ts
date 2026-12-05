import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import type { ReleasePlan } from '../../plan.ts';
import {
  type Candidate,
  type PublishedRelease,
  type VerifiedImages,
  checkPublished,
  checkPublishedGit,
  createFaultEnvironment,
  env,
  git,
  lookup,
  root,
  run,
  sha256
} from './publicationHarness.ts';

const exec = promisify(execFile);
const originalSha = 'a3c5a95dfc22692e04960dddf78f3c25491848b6';
const onboardingSha = '6e29b1882db8ea40387f56526257fb165c8912d6';
const mainRef = 'refs/heads/main';
const expectedApps = [
  { packageName: '@goto/api', directory: 'apps/api', version: '0.1.0' },
  { packageName: '@goto/nuxt-app', directory: 'apps/nuxt', version: '0.1.0' },
  { packageName: '@goto/vite-app', directory: 'apps/vite', version: '0.1.0' }
];
const expectedMessage = [
  'chore: release 3 apps',
  '',
  ...expectedApps.map((app) => `${app.packageName}:v${app.version}`)
].join('\n');

const validatedTip = async (checkout: string, sourceSha: string, evidence: string) => {
  mkdirSync(evidence);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), sourceSha);
  assert.equal(existsSync(join(checkout, 'node_modules')), false);
  const jobs: { name: string; args: string[]; startedAt: string; finishedAt?: string; status?: number }[] = [];
  const job = async (name: string, args: string[]) => {
    console.error(`Running ${name} for ${sourceSha}.`);
    const entry: (typeof jobs)[number] = { name, args, startedAt: new Date().toISOString() };
    jobs.push(entry);
    try {
      const { stdout, stderr } = await exec('pnpm', args, { cwd: checkout, env, maxBuffer: 64 * 1024 * 1024 });
      writeFileSync(join(evidence, `${name}.log`), stdout + stderr);
      entry.status = 0;
    } catch (error) {
      const output =
        error instanceof Error && 'stdout' in error && 'stderr' in error
          ? [error.stdout, error.stderr].filter((stream): stream is string => typeof stream === 'string').join('')
          : String(error);
      writeFileSync(join(evidence, `${name}.log`), output);
      entry.status = 1;
      throw new Error(`${name} failed for ${sourceSha}. See ${join(evidence, `${name}.log`)}.`, { cause: error });
    } finally {
      entry.finishedAt = new Date().toISOString();
    }
  };
  try {
    await job('install', ['install', '--frozen-lockfile']);
    await job('build', ['run', 'ci-cd:build']);
    const checks = await Promise.allSettled([
      job('lint', ['run', 'ci-cd:lint']),
      job('test', ['run', 'ci-cd:test', '--maxWorkers=1'])
    ]);
    const failures = checks.flatMap((check) => (check.status === 'rejected' ? [check.reason] : []));
    if (failures.length) throw new AggregateError(failures, `Validation failed for ${sourceSha}.`);
    assert.equal(git(checkout, 'rev-parse', 'HEAD'), sourceSha);
  } finally {
    writeFileSync(join(evidence, 'jobs.json'), `${JSON.stringify({ sourceSha, jobs }, null, 2)}\n`);
  }
};

export const rehearseStable = async (registry: string, builder: string, evidence: string, fixture: string) => {
  const remote = join(fixture, 'remote.git');
  const writer = join(fixture, 'writer');
  const bin = join(fixture, 'bin');
  const scratch = join(fixture, 'scratch');
  const namespace = `${registry}/rehearsal-stable-${randomUUID().slice(0, 12)}`;
  const publishedPath = join(evidence, 'published-release.json');
  const remoteGit = (...args: string[]) => git(root, '--git-dir', remote, ...args);
  const refs = () => remoteGit('for-each-ref', '--format=%(objectname) %(refname)');
  const save = (file: string, data: unknown) =>
    writeFileSync(join(evidence, file), `${JSON.stringify(data, null, 2)}\n`);
  const clone = (directory: string) => git(root, 'clone', '--quiet', '--no-local', remote, directory);
  mkdirSync(scratch);
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
  remoteGit('fetch', '--quiet', '--no-tags', root, `${originalSha}:${mainRef}`);
  clone(writer);

  const advance = (subject: string, ...files: string[]) => {
    if (files.length) git(writer, 'add', '--', ...files);
    git(
      writer,
      '-c',
      'user.name=Example Contributor',
      '-c',
      'user.email=example@example.invalid',
      'commit',
      '--quiet',
      '--no-verify',
      '--no-gpg-sign',
      '--allow-empty',
      '-m',
      subject
    );
    return git(writer, 'rev-parse', 'HEAD');
  };
  const userFile = 'apps/vite/public/rehearsal.txt';
  mkdirSync(dirname(join(writer, userFile)), { recursive: true });
  writeFileSync(join(writer, userFile), 'Example release source change\n');
  const userSha = advance('fix: include an example Vite public asset', userFile);
  assert.equal(refs(), `${originalSha} ${mainRef}`);

  const attempt = (
    checkout: string,
    sourceSha: string,
    name: string,
    args: string[],
    trace: string[],
    failure?: RegExp
  ) => {
    const log = join(evidence, `${name}.tools.log`);
    const toolEnv = createFaultEnvironment(bin, log, name, { TMPDIR: scratch, REHEARSAL_WRITER: writer });
    const command = ['--silent', join(root, 'ci-cd/release.ts'), '--source-sha', sourceSha, ...args];
    console.error(`Running ${name} for ${sourceSha}.`);
    const result = run(join(root, 'node_modules/.bin/vpx'), command, checkout, toolEnv);
    writeFileSync(join(evidence, `${name}.stderr.log`), result.stderr);
    writeFileSync(join(evidence, `${name}.stdout`), result.stdout);
    save(`${name}.refs.json`, refs().split('\n'));
    assert.deepEqual(readdirSync(scratch), [], `Temporary release files remained after ${name}`);
    if (failure) {
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, failure);
      assert.equal(existsSync(publishedPath), false);
    } else {
      assert.equal(result.status, 0, result.stderr);
    }
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').filter(Boolean), trace);
    return result;
  };

  const prepare = async (label: string, sourceSha: string) => {
    const checkout = join(fixture, label);
    clone(checkout);
    await validatedTip(checkout, sourceSha, join(evidence, `${label}-validation`));
    const cli = (step: string, args: string[], trace: string[], failure?: RegExp) =>
      attempt(checkout, sourceSha, `stable-${label}-${step}`, args, trace, failure);
    const planArgs = ['--onboarding-sha', onboardingSha];
    const plan: ReleasePlan = JSON.parse(cli('plan', planArgs, []).stdout);
    assert.equal(plan.status, 'release');
    assert.equal(plan.sourceSha, sourceSha);
    assert.equal(plan.releaseCommitMessage, expectedMessage);
    const source = ['--source-ref', mainRef];
    const preparation = cli('prepare', ['--prepare', ...source, ...planArgs], ['commit-tree', 'update-ref']);
    const candidate: Candidate = JSON.parse(preparation.stdout);
    assert.equal(candidate.status, 'release');
    assert.equal(candidate.sourceSha, sourceSha);
    assert.deepEqual(candidate.apps, expectedApps);
    assert.deepEqual(
      candidate.gitTags,
      expectedApps.map(({ packageName, version }) => `${packageName}-${version}`)
    );
    assert.equal(git(checkout, 'rev-list', '--parents', '-1', 'HEAD'), `${candidate.candidateSha} ${sourceSha}`);
    const preparationPath = join(evidence, `${label}-candidate.json`);
    writeFileSync(preparationPath, preparation.stdout);

    // Both gates passed above. Use the fixture's own push hooks for the publication attempts.
    const hooks = join(checkout, '.git/hooks');
    git(checkout, 'config', '--local', 'core.hooksPath', hooks);

    const receipts = join(evidence, `${label}-receipts`);
    mkdirSync(receipts);
    const registryArgs = [...source, '--registry-namespace', namespace, '--receipt-dir', receipts];
    const imageArgs = ['--images', preparationPath, ...registryArgs, '--builder', builder];
    const candidateTag = `candidate-${candidate.candidateSha}`;
    const imageTrace = [
      'build api',
      `tag api ${candidateTag}`,
      'build nuxt',
      `tag nuxt-app ${candidateTag}`,
      'build vite',
      `tag vite-app ${candidateTag}`
    ];
    const manifest = cli('images', imageArgs, imageTrace);
    const verified: VerifiedImages = JSON.parse(manifest.stdout);
    assert.equal(verified.status, 'release');
    assert.equal(verified.sourceSha, sourceSha);
    assert.equal(verified.candidateSha, candidate.candidateSha);
    assert.deepEqual(
      verified.images.map(({ packageName, directory, version }) => ({ packageName, directory, version })),
      expectedApps
    );
    for (const image of verified.images) {
      assert.equal(image.repository, `${namespace}/${image.packageName.slice(1)}`);
      assert.equal(image.candidateTag, candidateTag);
      assert.equal(await lookup(image.repository, candidateTag), image.digest);
    }
    const manifestPath = join(evidence, `${label}-verified-images.json`);
    writeFileSync(manifestPath, manifest.stdout);
    const publishArgs = ['--publish', preparationPath, manifestPath, ...registryArgs];
    const snapshot = () => ({
      head: git(checkout, 'rev-parse', 'HEAD'),
      refs: git(checkout, 'show-ref'),
      index: sha256(readFileSync(join(checkout, '.git/index'))),
      status: git(checkout, 'status', '--porcelain=v1', '--untracked-files=all'),
      receipts: readdirSync(receipts)
        .sort()
        .map((file) => [file, sha256(readFileSync(join(receipts, file)))])
    });
    return { checkout, hooks, plan, candidate, verified, cli, imageArgs, publishArgs, snapshot };
  };

  const old = await prepare('old', originalSha);
  const userPushHook = join(old.hooks, 'pre-push');
  writeFileSync(
    userPushHook,
    `#!/bin/sh
set -eu
git -C "$REHEARSAL_WRITER" push --no-verify origin HEAD:${mainRef}
printf 'user push\\n' >> "$REHEARSAL_TRACE"
`,
    { mode: 0o700 }
  );
  const oldBefore = old.snapshot();
  old.cli('publish', old.publishArgs, ['push', 'user push'], /Remote refs\/heads\/main moved.*Replan the release/);
  assert.deepEqual(old.snapshot(), oldBefore);
  assert.equal(refs(), `${userSha} ${mainRef}`);
  for (const image of old.verified.images) assert.equal(await lookup(image.repository, image.version), undefined);

  const fresh = await prepare('fresh', userSha);
  assert.notEqual(fresh.candidate.candidateSha, old.candidate.candidateSha);
  assert.deepEqual(fresh.candidate.gitTags, old.candidate.gitTags);
  assert.deepEqual(
    fresh.plan.apps,
    old.plan.apps.map((app) =>
      app.packageName === '@goto/vite-app'
        ? {
            ...app,
            contributions: [
              ...app.contributions,
              {
                sha: userSha,
                subject: 'fix: include an example Vite public asset',
                reasons: [{ kind: 'app', path: userFile }]
              }
            ]
          }
        : app
    )
  );
  save('unreleased-range.json', { originalSha, userSha, originalPlan: old.plan, newPlan: fresh.plan });

  const { sourceSha, candidateSha, gitTags } = fresh.candidate;
  const expectedRelease: PublishedRelease = {
    status: 'completed',
    sourceSha,
    candidateSha,
    images: fresh.verified.images.map((image, index) => ({
      ...image,
      gitTag: gitTags[index],
      versionAlias: `${image.repository}:${image.version}`
    }))
  };
  const before = fresh.snapshot();
  assert.equal(before.status, '');
  attempt(
    fresh.checkout,
    sourceSha,
    'stable-lost-push-interrupted-alias',
    fresh.publishArgs,
    ['push', 'lost push response', 'tag api 0.1.0', 'tag nuxt-app 0.1.0'],
    /Could not publish image version alias.*nuxt-app:0\.1\.0/
  );
  assert.deepEqual(fresh.snapshot(), before);
  const publishedGit = checkPublishedGit(remote, candidateSha, mainRef, expectedRelease, expectedMessage);
  const tagRows = publishedGit.tags.map(({ gitTag, object }) => `${object} refs/tags/${gitTag}`);
  assert.deepEqual(refs().split('\n'), [`${candidateSha} ${mainRef}`, ...tagRows]);
  save('interrupted-publication-git.json', publishedGit);
  const resolvedBefore = await Promise.all(
    expectedRelease.images.map((image) => lookup(image.repository, image.version))
  );
  assert.deepEqual(resolvedBefore, [expectedRelease.images[0].digest, undefined, undefined]);
  save(
    'interrupted-aliases.json',
    expectedRelease.images.map((image, index) => ({ alias: image.versionAlias, digest: resolvedBefore[index] ?? null }))
  );

  git(writer, 'fetch', '--quiet', 'origin');
  git(writer, 'merge', '--quiet', '--ff-only', 'origin/main');
  const nextTip = advance('docs: advance main after release publication');
  git(writer, 'push', '--quiet', '--no-verify', 'origin', `HEAD:${mainRef}`);
  const finalRefs = [`${nextTip} ${mainRef}`, ...tagRows];
  assert.deepEqual(refs().split('\n'), finalRefs);

  old.cli(
    'competing-publish',
    old.publishArgs,
    [],
    /Remote release tags exist, but candidate.*absent from the first-parent history/
  );
  assert.deepEqual(old.snapshot(), oldBefore);
  assert.deepEqual(refs().split('\n'), finalRefs);
  assert.deepEqual(JSON.parse(fresh.cli('retry-images', fresh.imageArgs, []).stdout), fresh.verified);
  const completed = fresh.cli('resume-publish', fresh.publishArgs, ['tag nuxt-app 0.1.0', 'tag vite-app 0.1.0']);
  assert.deepEqual(JSON.parse(completed.stdout), expectedRelease);
  assert.doesNotMatch(completed.stderr, /Changesets version/);
  const retry = fresh.cli('retry-publish', fresh.publishArgs, []);
  assert.deepEqual(JSON.parse(retry.stdout), expectedRelease);
  assert.doesNotMatch(retry.stderr, /Changesets version/);
  assert.deepEqual(fresh.snapshot(), before);
  assert.deepEqual(refs().split('\n'), finalRefs);
  save('verified-publication.json', await checkPublished(remote, nextTip, mainRef, expectedRelease, expectedMessage));
  writeFileSync(publishedPath, completed.stdout);
  process.stdout.write(completed.stdout);
};
