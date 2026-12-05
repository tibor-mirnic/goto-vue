import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type Candidate,
  type PublishedRelease,
  type VerifiedImages,
  checkPublished,
  checkPublishedGit,
  checked,
  createFaultEnvironment,
  git,
  lookup,
  root,
  run
} from './publicationHarness.ts';

const mainRef = 'refs/heads/main';
const branchRef = 'refs/heads/support/field-reports';
const contenderRef = 'refs/heads/alternative-repair';
const initialSource = 'a3c5a95dfc22692e04960dddf78f3c25491848b6';
const onboardingSha = '6e29b1882db8ea40387f56526257fb165c8912d6';
const app = { packageName: '@goto/vite-app', directory: 'apps/vite' };
const stableVersion = '0.1.0';
const nextVersion = '0.1.1';
const baseTag = `${app.packageName}-${stableVersion}`;
const indexPath = `${app.directory}/index.html`;
const initialTitle = '<title>Palettes</title>';
const fixedTitle = '<title>Palette catalog</title>';
const description = 'name="description" content="Browse color palettes."';
const branchName = (ref: string) => ref.slice('refs/heads/'.length);
const appVersion = (version: string) => ({ ...app, version });
const bootstrapApps = [
  { packageName: '@goto/api', directory: 'apps/api', version: stableVersion },
  { packageName: '@goto/nuxt-app', directory: 'apps/nuxt', version: stableVersion },
  appVersion(stableVersion)
];
const message = (apps: Candidate['apps']) =>
  `chore: release ${apps.length} app${apps.length === 1 ? '' : 's'}\n\n${apps
    .map(({ packageName, version }) => `${packageName}:v${version}`)
    .join('\n')}`;

export const rehearseHotfix = async (
  registry: string,
  builder: string,
  evidence: string,
  fixture: string,
  delivery = false
) => {
  const remote = join(fixture, 'hotfix-remote.git');
  const checkout = join(fixture, 'hotfix-checkout');
  const contender = join(fixture, 'hotfix-contender');
  const bin = join(fixture, 'hotfix-bin');
  const hooks = join(fixture, 'hotfix-hooks');
  const receipts = join(evidence, 'hotfix-receipts');
  const namespace = `${registry}/rehearsal-hotfix-${randomUUID().slice(0, 12)}`;
  const file = (name: string) => join(evidence, name);
  const save = (name: string, value: unknown) => writeFileSync(file(name), `${JSON.stringify(value, null, 2)}\n`);
  mkdirSync(receipts);
  mkdirSync(hooks);

  const clone = (directory: string) => {
    checked('git', ['clone', '--quiet', '--no-local', remote, directory]);
    git(directory, 'config', '--local', 'user.name', 'Release Rehearsal');
    git(directory, 'config', '--local', 'user.email', 'rehearsal@example.invalid');
    git(directory, 'config', '--local', 'commit.gpgSign', 'false');
    git(directory, 'config', '--local', 'core.hooksPath', hooks);
    symlinkSync(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir');
  };
  const refs = () =>
    Object.fromEntries(
      git(remote, 'for-each-ref', '--format=%(refname) %(objectname)')
        .split('\n')
        .map((line) => line.split(' '))
    );
  const stage = (
    name: string,
    cwd: string,
    source: string,
    ref: string,
    args: string[],
    { failure, trace }: { failure?: RegExp; trace?: string[] } = {}
  ) => {
    const traceFile = file(`${name}.tools.log`);
    console.error(`Running ${name} for ${source} on ${ref}.`);
    const result = run(
      join(root, 'node_modules/.bin/vpx'),
      ['--silent', join(root, 'ci-cd/release.ts'), '--source-sha', source, '--source-ref', ref, ...args],
      cwd,
      createFaultEnvironment(bin, traceFile, name)
    );
    writeFileSync(file(`${name}.stderr.log`), result.stderr);
    writeFileSync(file(`${name}.stdout`), result.stdout);
    save(`${name}.refs.json`, refs());
    assert.equal(result.status, failure ? 1 : 0, result.stderr);
    if (failure) {
      assert.equal(result.stdout, '');
      assert.match(result.stderr, failure);
    }
    if (trace) assert.deepEqual(readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean), trace);
    return result.stdout;
  };
  const prepare = (
    name: string,
    cwd: string,
    source: string,
    ref: string,
    apps: Candidate['apps'],
    selection: string[]
  ) => {
    const candidate = JSON.parse(stage(name, cwd, source, ref, ['--prepare', ...selection])) as Candidate;
    assert.equal(candidate.status, 'release');
    assert.equal(candidate.sourceSha, source);
    assert.equal(candidate.candidateSha, git(cwd, 'rev-parse', 'HEAD'));
    assert.equal(git(cwd, 'rev-list', '--parents', '-n', '1', 'HEAD'), `${candidate.candidateSha} ${source}`);
    assert.deepEqual(candidate.apps, apps);
    assert.deepEqual(
      candidate.gitTags,
      apps.map(({ packageName, version }) => `${packageName}-${version}`)
    );
    assert.equal(candidate.releaseCommitMessage, message(apps));
    return { candidate, path: file(`${name}.stdout`) };
  };
  const registryArgs = ['--registry-namespace', namespace, '--receipt-dir', receipts];
  const stageImages = (
    name: string,
    cwd: string,
    ref: string,
    { candidate, path }: ReturnType<typeof prepare>,
    context: string[] = [],
    trace?: string[]
  ) => {
    const verified = JSON.parse(
      stage(
        name,
        cwd,
        candidate.sourceSha,
        ref,
        ['--images', path, '--builder', builder, ...registryArgs, ...context],
        { trace }
      )
    ) as VerifiedImages;
    assert.equal(verified.status, 'release');
    assert.equal(verified.sourceSha, candidate.sourceSha);
    assert.equal(verified.candidateSha, candidate.candidateSha);
    assert.deepEqual(
      verified.images.map(({ repository, candidateTag, digest, ...versionedApp }) => {
        assert.equal(repository, `${namespace}/${versionedApp.packageName.slice(1)}`);
        assert.equal(candidateTag, `candidate-${candidate.candidateSha}`);
        assert.match(digest, /^sha256:[a-f0-9]{64}$/);
        return versionedApp;
      }),
      candidate.apps
    );
    return { verified, path: file(`${name}.stdout`) };
  };
  const expectedPublication = (
    { candidate }: ReturnType<typeof prepare>,
    { verified }: ReturnType<typeof stageImages>
  ) => ({
    status: 'completed' as const,
    sourceSha: candidate.sourceSha,
    candidateSha: candidate.candidateSha,
    images: verified.images.map((image, index) => ({
      ...image,
      gitTag: candidate.gitTags[index],
      versionAlias: `${image.repository}:${image.version}`
    }))
  });
  const publish = (
    name: string,
    cwd: string,
    ref: string,
    prepared: ReturnType<typeof prepare>,
    verified: ReturnType<typeof stageImages>,
    context: string[] = [],
    options?: Parameters<typeof stage>[5]
  ) =>
    stage(
      name,
      cwd,
      prepared.candidate.sourceSha,
      ref,
      ['--publish', prepared.path, verified.path, ...registryArgs, ...context],
      options
    );
  const confirm = async (
    name: string,
    stdout: string,
    ref: string,
    prepared: ReturnType<typeof prepare>,
    images: ReturnType<typeof stageImages>
  ) => {
    const published = JSON.parse(stdout) as PublishedRelease;
    const expected = expectedPublication(prepared, images);
    const { status, sourceSha, candidateSha } = published;
    assert.deepEqual({ status, sourceSha, candidateSha, images: published.images }, expected);
    save(
      `${name}-publication.json`,
      await checkPublished(remote, candidateSha, ref, published, message(prepared.candidate.apps))
    );
    return published;
  };
  checked('git', ['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  git(remote, 'fetch', '--quiet', '--no-tags', root, `${initialSource}:${mainRef}`);
  clone(checkout);
  const basePrepared = prepare('hotfix-base-prepare', checkout, initialSource, mainRef, bootstrapApps, [
    '--onboarding-sha',
    onboardingSha
  ]);
  const baseImages = stageImages('hotfix-base-images', checkout, mainRef, basePrepared);
  const base = await confirm(
    'hotfix-base',
    publish('hotfix-base-publish', checkout, mainRef, basePrepared, baseImages),
    mainRef,
    basePrepared,
    baseImages
  );
  const baseSha = base.candidateSha;
  const stableRefs = refs();
  const baseTagSha = stableRefs[`refs/tags/${baseTag}`];
  const baseImage = base.images.find(({ gitTag }) => gitTag === baseTag);
  assert(baseTagSha && baseImage);
  assert.equal(git(remote, 'rev-parse', '--verify', `refs/tags/${baseTag}^{tag}`), baseTagSha);
  const protectedContext = {
    baseTag,
    baseTagSha,
    activeBranches: [{ packageName: app.packageName, targetVersion: nextVersion, branchRef }]
  };
  const context = (name: string, value: unknown) => {
    save(`${name}.json`, value);
    return ['--hotfix-context', file(`${name}.json`)];
  };
  const selected = context('hotfix-selection', protectedContext);
  const commitFix = (from: string, to: string, subject: string) => {
    const path = join(checkout, indexPath);
    const before = readFileSync(path, 'utf8');
    assert(before.includes(from));
    writeFileSync(path, before.replace(from, to));
    git(checkout, 'add', '--', indexPath);
    git(checkout, 'commit', '--quiet', '-m', subject);
    return git(checkout, 'rev-parse', 'HEAD');
  };
  const assertPublishedBase = async () => {
    const current = refs();
    for (const [ref, sha] of Object.entries(stableRefs)) {
      assert.equal(current[ref], sha, `Stable ref changed during hotfix publication: ${ref}`);
    }
    assert.equal(await lookup(baseImage.repository, stableVersion), baseImage.digest);
  };
  const verifyHtml = (name: string, alias: string, hasDescription: boolean) => {
    const container = checked('docker', ['create', '--pull=never', alias, '/unused']).trim();
    try {
      const path = file(`${name}.index.html`);
      checked('docker', ['cp', `${container}:/dist/index.html`, path]);
      const html = readFileSync(path, 'utf8');
      assert(html.includes(fixedTitle), `Expected fixed tab title in ${alias}`);
      assert.equal(html.includes(description), hasDescription);
    } finally {
      checked('docker', ['rm', '--force', container]);
    }
  };

  git(checkout, 'fetch', '--quiet', '--tags', 'origin');
  git(checkout, 'switch', '--quiet', '-c', branchName(branchRef), baseSha);
  const firstSource = commitFix(initialTitle, fixedTitle, 'fix(vite): clarify the palette catalog tab title');
  git(
    checkout,
    'push',
    '--quiet',
    '--atomic',
    'origin',
    `${firstSource}:${branchRef}`,
    `${firstSource}:${contenderRef}`
  );
  clone(contender);
  git(contender, 'switch', '--quiet', '-c', branchName(contenderRef), firstSource);
  const before = refs();
  stage('hotfix-competing-policy', contender, firstSource, contenderRef, ['--prepare', ...selected], {
    failure: /only active branch/,
    trace: []
  });
  assert.deepEqual(refs(), before);
  assert.equal(git(contender, 'rev-parse', 'HEAD'), firstSource);

  const firstVersion = `${nextVersion}-hotfix.1`;
  const first = prepare('hotfix-1-prepare', checkout, firstSource, branchRef, [appVersion(firstVersion)], selected);
  const firstContext = context('hotfix-1-attempt', { ...protectedContext, candidateSha: first.candidate.candidateSha });
  const firstImages = stageImages('hotfix-1-images', checkout, branchRef, first, firstContext);

  // Both runners use the same source, producing identical candidate commits with different branch bindings.
  const contenderPolicy = {
    ...protectedContext,
    activeBranches: [{ ...protectedContext.activeBranches[0], branchRef: contenderRef }]
  };
  const competing = prepare(
    'hotfix-competing-prepare',
    contender,
    firstSource,
    contenderRef,
    [appVersion(firstVersion)],
    context('hotfix-competing-selection', contenderPolicy)
  );
  assert.equal(competing.candidate.candidateSha, first.candidate.candidateSha);
  const competingContext = context('hotfix-competing-attempt', {
    ...contenderPolicy,
    candidateSha: competing.candidate.candidateSha
  });
  const competingImages = stageImages(
    'hotfix-competing-images',
    contender,
    contenderRef,
    competing,
    competingContext,
    []
  );
  assert.deepEqual(competingImages.verified.images, firstImages.verified.images);
  assert.deepEqual(refs(), before);
  const currentOwners = ['--hotfix-owners', file('hotfix-owners.json')];
  save('hotfix-owners.json', { activeBranches: contenderPolicy.activeBranches });
  publish('hotfix-reassigned-publish', checkout, branchRef, first, firstImages, [...firstContext, ...currentOwners], {
    failure: /only current active branch/,
    trace: []
  });
  assert.deepEqual(refs(), before);
  save('hotfix-owners.json', { activeBranches: protectedContext.activeBranches });
  publish('hotfix-interrupted-alias', checkout, branchRef, first, firstImages, [...firstContext, ...currentOwners], {
    failure: /Could not publish image version alias/,
    trace: ['push', `tag vite-app ${firstVersion}`]
  });
  const interrupted = refs();
  const firstTagRef = `refs/tags/${first.candidate.gitTags[0]}`;
  const firstTagSha = interrupted[firstTagRef];
  assert(firstTagSha && firstTagSha !== first.candidate.candidateSha);
  assert.deepEqual(interrupted, { ...before, [branchRef]: first.candidate.candidateSha, [firstTagRef]: firstTagSha });
  const firstGit = checkPublishedGit(
    remote,
    first.candidate.candidateSha,
    branchRef,
    expectedPublication(first, firstImages),
    message(first.candidate.apps)
  );
  save('hotfix-interrupted-git.json', firstGit);
  const [{ repository, digest }] = firstImages.verified.images;
  assert.equal(await lookup(repository, firstVersion), undefined);
  assert.equal(await lookup(repository, digest), digest);
  await assertPublishedBase();

  publish('hotfix-competing-publish', contender, contenderRef, competing, competingImages, competingContext, {
    failure: /candidate .* absent from the first-parent history/,
    trace: []
  });
  assert.deepEqual(refs(), interrupted);
  assert.equal(await lookup(repository, firstVersion), undefined);

  const retryRefs = () => ({
    head: git(checkout, 'rev-parse', 'HEAD'),
    branchSha: git(checkout, 'rev-parse', branchRef),
    objectSha: git(checkout, 'rev-parse', `${firstTagRef}^{tag}`)
  });
  git(checkout, 'fetch', '--quiet', '--no-tags', 'origin', `${firstTagRef}:${firstTagRef}`);
  const tagsOnly = retryRefs();
  assert.deepEqual(tagsOnly, { head: first.candidate.candidateSha, branchSha: firstSource, objectSha: firstTagSha });
  publish('hotfix-tags-only-retry', checkout, branchRef, first, firstImages, firstContext, {
    failure: /must be on the selected first-parent history/,
    trace: []
  });
  assert.deepEqual(refs(), interrupted);
  assert.equal(await lookup(repository, firstVersion), undefined);

  git(checkout, 'fetch', '--quiet', '--atomic', '--tags', 'origin', `${branchRef}:${branchRef}`);
  const refreshed = retryRefs();
  assert.deepEqual(refreshed, { ...tagsOnly, branchSha: first.candidate.candidateSha });
  save('hotfix-1-retry-checkout.json', { branchRef, tagRef: firstTagRef, tagsOnly, refreshed });
  const localBeforeRetry = git(checkout, 'show-ref', '--head');
  const retry = publish('hotfix-1-retry', checkout, branchRef, first, firstImages, firstContext, {
    trace: [`tag vite-app ${firstVersion}`]
  });
  assert.equal(git(checkout, 'show-ref', '--head'), localBeforeRetry);
  assert.deepEqual(refs(), interrupted);
  const resumed = await confirm('hotfix-1', retry, branchRef, first, firstImages);
  if (delivery) {
    const { rehearseDelivery } = await import('./delivery.ts');
    await rehearseDelivery(file('hotfix-base-publish.stdout'), file('hotfix-1-retry.stdout'), evidence, fixture);
    return;
  }
  verifyHtml('hotfix-1', resumed.images[0].versionAlias, false);

  git(checkout, 'switch', '--quiet', branchName(branchRef));
  const secondSource = commitFix(
    fixedTitle,
    `<meta ${description} />\n    ${fixedTitle}`,
    'fix(vite): describe the palette catalog in page metadata'
  );
  git(checkout, 'push', '--quiet', 'origin', `${secondSource}:${branchRef}`);
  const secondVersion = `${nextVersion}-hotfix.2`;
  const second = prepare('hotfix-2-prepare', checkout, secondSource, branchRef, [appVersion(secondVersion)], selected);
  const secondContext = context('hotfix-2-attempt', {
    ...protectedContext,
    candidateSha: second.candidate.candidateSha
  });
  const secondImages = stageImages('hotfix-2-images', checkout, branchRef, second, secondContext);
  const secondOutput = publish(
    'hotfix-2-publish',
    checkout,
    branchRef,
    second,
    secondImages,
    [...secondContext, ...currentOwners],
    { trace: ['push', `tag vite-app ${secondVersion}`] }
  );
  const secondRelease = await confirm('hotfix-2', secondOutput, branchRef, second, secondImages);
  const afterSecond = refs();
  const secondTagRef = `refs/tags/${second.candidate.gitTags[0]}`;
  assert(afterSecond[secondTagRef] && afterSecond[secondTagRef] !== secondRelease.candidateSha);
  assert.deepEqual(afterSecond, {
    ...interrupted,
    [branchRef]: secondRelease.candidateSha,
    [secondTagRef]: afterSecond[secondTagRef]
  });
  await assertPublishedBase();
  assert.equal(await lookup(repository, firstVersion), digest);
  assert.notEqual(secondRelease.images[0].digest, digest);
  verifyHtml('hotfix-2', secondRelease.images[0].versionAlias, true);

  git(checkout, 'fetch', '--quiet', '--tags', 'origin');
  git(checkout, 'switch', '--quiet', 'main');
  git(checkout, 'cherry-pick', firstSource, secondSource);
  const forwarded = git(checkout, 'rev-parse', 'HEAD');
  const cherryPicks = git(checkout, 'rev-list', '--reverse', `${baseSha}..${forwarded}`).split('\n');
  assert.equal(cherryPicks.length, 2);
  for (const [index, source] of [firstSource, secondSource].entries()) {
    assert.equal(
      git(checkout, 'log', '-1', '--format=%B', cherryPicks[index]),
      git(checkout, 'log', '-1', '--format=%B', source)
    );
    assert.equal(git(checkout, 'diff-tree', '--no-commit-id', '--name-only', '-r', cherryPicks[index]), indexPath);
  }
  for (const candidate of [resumed.candidateSha, secondRelease.candidateSha]) {
    assert.equal(run('git', ['merge-base', '--is-ancestor', candidate, forwarded], checkout).status, 1);
  }
  assert.equal(git(checkout, 'diff', '--name-only', baseSha, forwarded), indexPath);
  assert.equal(
    git(checkout, 'show', `${forwarded}:${indexPath}`),
    git(checkout, 'show', `${secondSource}:${indexPath}`)
  );
  assert.equal(JSON.parse(git(checkout, 'show', `${forwarded}:${app.directory}/package.json`)).version, stableVersion);
  git(checkout, 'push', '--quiet', 'origin', `${forwarded}:${mainRef}`);

  const stable = prepare('hotfix-forward-prepare', checkout, forwarded, mainRef, [appVersion(nextVersion)], []);
  const stableImages = stageImages('hotfix-forward-images', checkout, mainRef, stable);
  const stableOutput = publish('hotfix-forward-publish', checkout, mainRef, stable, stableImages, [], {
    trace: ['push', `tag vite-app ${nextVersion}`]
  });
  const stableRelease = await confirm('hotfix-forward', stableOutput, mainRef, stable, stableImages);
  const final = refs();
  const finalTagRef = `refs/tags/${stable.candidate.gitTags[0]}`;
  assert(final[finalTagRef] && final[finalTagRef] !== stableRelease.candidateSha);
  assert.deepEqual(final, { ...afterSecond, [mainRef]: stableRelease.candidateSha, [finalTagRef]: final[finalTagRef] });
  assert.equal(await lookup(repository, stableVersion), baseImage.digest);
  assert.equal(await lookup(repository, firstVersion), digest);
  assert.equal(await lookup(repository, secondVersion), secondRelease.images[0].digest);
  verifyHtml('hotfix-forward', stableRelease.images[0].versionAlias, true);

  const result = {
    base,
    branchRef,
    contenderRef,
    hotfixes: [resumed, secondRelease],
    cherryPicks,
    stable: stableRelease
  };
  save('hotfix-summary.json', result);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
};
