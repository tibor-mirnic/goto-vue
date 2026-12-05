import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve, sep } from 'node:path';

import { imageRepositoryPathForPackage, isImageDigest } from '../../imageReference.ts';
import { createManifestReader } from '../../manifests.ts';
import type { ReleasePlan } from '../../plan.ts';
import { dockerfileForApp, readReleaseConfig, releaseConfigPath, repositoryPathForApp } from '../../releaseConfig.ts';
import { defaultStableBranchRef, readStableBranchRef } from '../../stableBranch.ts';
import {
  type Candidate,
  type PublishedRelease,
  type VerifiedImages,
  checkPublishedGit,
  env,
  git,
  lookup,
  root,
  run
} from './publicationHarness.ts';

const onboardingSha = '6e29b1882db8ea40387f56526257fb165c8912d6';

export const rehearseSmoke = async (
  registry: string,
  builder: string,
  evidence: string,
  fixture: string,
  revision = 'HEAD'
) => {
  const gitReviewed = (...args: string[]) => git(root, ...args);
  const reviewedSha = gitReviewed('rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`);
  const stableRef = readStableBranchRef(gitReviewed, reviewedSha);
  const stableBranch = stableRef.slice('refs/heads/'.length);
  const config = readReleaseConfig(gitReviewed, reviewedSha);
  const remote = join(fixture, 'remote.git');
  const checkout = join(fixture, 'checkout');
  const receipts = join(evidence, 'receipts');
  const scratch = join(fixture, 'scratch');
  const namespace = `${registry}/rehearsal-smoke-${randomUUID().slice(0, 12)}`;
  const save = (file: string, data: unknown) =>
    writeFileSync(join(evidence, file), `${JSON.stringify(data, null, 2)}\n`);
  const gitAt = (...args: string[]) => git(checkout, ...args);
  const assertLocalOrigin = () =>
    assert.deepEqual(gitAt('remote', 'get-url', '--push', '--all', 'origin').split('\n'), [remote]);

  mkdirSync(receipts);
  mkdirSync(scratch);
  gitReviewed('init', '--quiet', '--bare', '--template=', `--initial-branch=${stableBranch}`, remote);
  const tags = git(root, 'for-each-ref', `--merged=${reviewedSha}`, '--format=%(refname)', 'refs/tags')
    .split('\n')
    .filter(Boolean);
  git(
    root,
    '--git-dir',
    remote,
    'fetch',
    '--quiet',
    '--no-tags',
    root,
    `${reviewedSha}:${stableRef}`,
    ...tags.map((tag) => `${tag}:${tag}`)
  );
  git(root, 'clone', '--quiet', '--no-local', '--template=', remote, checkout);
  assert.equal(gitAt('rev-parse', 'HEAD'), reviewedSha);
  assert.equal(gitAt('symbolic-ref', 'HEAD'), stableRef);
  assertLocalOrigin();
  assert.equal(existsSync(join(checkout, 'node_modules')), false);
  const baseTags = tags.map((ref) => {
    const object = gitAt('rev-parse', '--verify', ref);
    assert.equal(object, git(root, 'rev-parse', '--verify', ref));
    return { ref, object };
  });
  const apps = Array.from(createManifestReader(gitAt)(reviewedSha), ([packageName, { path }]) => ({
    packageName,
    directory: dirname(path)
  })).sort((left, right) => left.packageName.localeCompare(right.packageName, 'en'));
  assert(apps.length > 0, `No deployable apps at ${reviewedSha}.`);

  const rootDependencies = join(root, 'node_modules') + sep;
  const toolEnv: NodeJS.ProcessEnv = {
    ...env,
    CI: 'true',
    VP_GIT_HOOKS: '0',
    PATH: env.PATH?.split(delimiter)
      .filter((path) => !resolve(path).startsWith(rootDependencies))
      .join(delimiter)
  };
  const commands: { step: string; args: string[]; head: string; status: number | null }[] = [];
  const pnpm = (step: string, ...args: string[]) => {
    const head = gitAt('rev-parse', 'HEAD');
    console.error(`Running pnpm ${args.join(' ')} in the smoke checkout at ${head}.`);
    const result = run('pnpm', args, checkout, toolEnv);
    commands.push({ step, args, head, status: result.status });
    save('smoke-commands.json', { cwd: checkout, executable: 'pnpm', commands });
    writeFileSync(join(evidence, `${step}.stdout`), result.stdout);
    writeFileSync(join(evidence, `${step}.stderr.log`), result.stderr);
    assert.equal(result.status, 0, `${step} failed at ${head}. See ${join(evidence, `${step}.stderr.log`)}.`);
    return result.stdout;
  };

  let sourceSha = reviewedSha;
  const sourceChanges: string[] = [];
  const recordRevisions = (candidateSha?: string, inputs?: Record<string, string>) =>
    save('smoke-revisions.json', {
      reviewedSha,
      reviewedTree: gitAt('rev-parse', `${reviewedSha}^{tree}`),
      stableRef,
      sourceSha,
      sourceTree: gitAt('rev-parse', `${sourceSha}^{tree}`),
      sourceChanges,
      candidateSha,
      candidateTree: candidateSha && gitAt('rev-parse', `${candidateSha}^{tree}`),
      baseTags,
      inputs,
      namespace
    });
  recordRevisions();
  pnpm('install', 'install', '--frozen-lockfile');
  const dependencies = join(checkout, 'node_modules');
  assert.equal(realpathSync(dependencies), dependencies);
  for (const binary of ['vp', 'vpx']) assert(existsSync(join(dependencies, '.bin', binary)));

  const planAt = (step: string): ReleasePlan => {
    const stdout = pnpm(
      step,
      '--silent',
      'run',
      'ci-cd:plan',
      '--source-sha',
      sourceSha,
      '--onboarding-sha',
      onboardingSha
    );
    const plan: ReleasePlan = JSON.parse(stdout.replace(/^\$ [^\n]*\n/, ''));
    assert.equal(plan.sourceSha, sourceSha);
    return plan;
  };
  let plan = planAt('reviewed-plan');
  const missingApps = apps.filter(
    ({ packageName }) => !plan.apps.some((app) => app.packageName === packageName && app.proposedVersion)
  );
  if (missingApps.length) {
    const readIgnoreRules = (file: string) => {
      const entry = gitAt('--literal-pathspecs', 'ls-tree', reviewedSha, '--', file);
      if (!entry) return undefined;
      assert.match(entry, /^100(?:644|755) blob /, `${file} must be a regular file.`);
      return execFileSync('git', ['cat-file', 'blob', `${reviewedSha}:${file}`], { cwd: checkout, env });
    };
    const comment = Buffer.from('\n# Example release rehearsal source change\n');
    const ignoreFiles = new Set(
      missingApps.map(({ directory }) => `${dockerfileForApp(config, directory)}.dockerignore`)
    );
    for (const file of ignoreFiles) {
      const location = join(checkout, file);
      assert.equal(realpathSync(dirname(location)), dirname(location), `${file} must be within the smoke checkout.`);
      const existing = lstatSync(location, { throwIfNoEntry: false });
      assert(!existing || existing.isFile(), `${file} must be a regular file.`);
      const rules = readIgnoreRules(file) ?? readIgnoreRules('.dockerignore') ?? Buffer.alloc(0);
      writeFileSync(location, Buffer.concat([rules, comment]), { flag: existing ? 'w' : 'wx' });
      sourceChanges.push(file);
    }
    gitAt('add', '--force', '--', ...sourceChanges);
    gitAt(
      '-c',
      'user.name=Example Contributor',
      '-c',
      'user.email=example@example.invalid',
      'commit',
      '--quiet',
      '--no-verify',
      '--no-gpg-sign',
      '-m',
      'fix: include example release rehearsal source changes'
    );
    sourceSha = gitAt('rev-parse', 'HEAD');
    assert.equal(gitAt('rev-parse', 'HEAD^'), reviewedSha);
    assertLocalOrigin();
    gitAt('push', '--quiet', '--no-verify', 'origin', `HEAD:${stableRef}`);
    recordRevisions();
    plan = planAt('source-plan');
  }
  assert.equal(plan.status, 'release');
  const versions = plan.apps.filter(({ proposedVersion }) => proposedVersion !== null);
  assert.deepEqual(
    versions.map(({ packageName }) => packageName),
    apps.map(({ packageName }) => packageName)
  );

  const sourceArgs = ['--source-sha', sourceSha, '--source-ref', stableRef];
  const prepare = pnpm('prepare', '--silent', 'run', 'ci-cd:release', ...sourceArgs, '--onboarding-sha', onboardingSha);
  const candidate: Candidate = JSON.parse(prepare);
  const { candidateSha } = candidate;
  assert.equal(candidate.status, 'release');
  assert.equal(candidate.sourceSha, sourceSha);
  assert.equal(candidate.releaseCommitMessage, plan.releaseCommitMessage);
  assert.deepEqual(candidate.gitTags, plan.gitTags);
  assert.deepEqual(
    candidate.apps,
    apps.map((app, index) => ({ ...app, version: versions[index].proposedVersion }))
  );
  assert.equal(gitAt('rev-list', '--parents', '-1', 'HEAD'), `${candidateSha} ${sourceSha}`);
  const policyPaths = [releaseConfigPath, '.changeset/config.json'].filter((path) =>
    gitAt('--literal-pathspecs', 'ls-tree', reviewedSha, '--', path)
  );
  const inputs = Object.fromEntries(
    Array.from(
      new Set([
        'package.json',
        'pnpm-lock.yaml',
        'ci-cd/release.ts',
        'ci-cd/release',
        ...policyPaths,
        ...apps.map(({ directory }) => dockerfileForApp(config, directory))
      ]),
      (path) => {
        const object = gitAt('rev-parse', `${reviewedSha}:${path}`);
        assert.equal(gitAt('rev-parse', `${candidateSha}:${path}`), object, path);
        return [path, object];
      }
    )
  );
  recordRevisions(candidateSha, inputs);

  const preparationPath = join(evidence, 'prepare.stdout');
  const imageArgs = [...sourceArgs, '--registry-namespace', namespace, '--receipt-dir', receipts];
  toolEnv.TMPDIR = scratch;
  const images: VerifiedImages = JSON.parse(
    pnpm('images', '--silent', 'run', 'ci-cd:release:images', preparationPath, ...imageArgs, '--builder', builder)
  );
  assert.equal(images.status, 'release');
  assert.equal(images.sourceSha, sourceSha);
  assert.equal(images.candidateSha, candidateSha);
  assert.deepEqual(
    images.images.map(({ packageName, directory, version }) => ({ packageName, directory, version })),
    candidate.apps
  );
  for (const image of images.images) {
    const path = repositoryPathForApp(config, image.packageName);
    assert.equal(image.repository, `${namespace}/${path}`);
    assert.equal(image.repositoryPath, path === imageRepositoryPathForPackage(image.packageName) ? undefined : path);
    assert.equal(image.candidateTag, `candidate-${candidateSha}`);
    assert(isImageDigest(image.digest), `Invalid image digest for ${image.packageName}.`);
  }

  assertLocalOrigin();
  const publication = pnpm(
    'publish',
    '--silent',
    'run',
    'ci-cd:release:publish',
    preparationPath,
    join(evidence, 'images.stdout'),
    ...imageArgs
  );
  const release: PublishedRelease = JSON.parse(publication);
  assert.deepEqual(release, {
    status: 'completed',
    sourceSha,
    candidateSha,
    ...(stableRef !== defaultStableBranchRef && { stableRef }),
    ...(images.images.some(({ repositoryPath }) => repositoryPath !== undefined) && { registryNamespace: namespace }),
    images: images.images.map((image, index) => ({
      ...image,
      gitTag: candidate.gitTags[index],
      versionAlias: `${image.repository}:${image.version}`
    }))
  });
  save('smoke-git.json', checkPublishedGit(remote, candidateSha, stableRef, release, plan.releaseCommitMessage));
  const digests = await Promise.all(
    release.images.map(async ({ repository, version, candidateTag, digest }) => {
      const selectors = [candidateTag, version, digest];
      const resolved = await Promise.all(selectors.map((selector) => lookup(repository, selector)));
      assert.deepEqual(resolved, [digest, digest, digest]);
      return {
        repository,
        digests: Object.fromEntries(selectors.map((selector, index) => [selector, resolved[index]]))
      };
    })
  );
  assert.deepEqual(readdirSync(scratch), [], 'Temporary release files remained after publication.');
  save('smoke-registry-digests.json', digests);
  process.stdout.write(publication);
};
