import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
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
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { type Image, checked, env, lookup, reference, root, run, sha256, tagReference } from './publicationHarness.ts';
import { verifyRuntimeImages } from './runtime.ts';
const sourceSha = 'a3c5a95dfc22692e04960dddf78f3c25491848b6';
const onboardingSha = '6e29b1882db8ea40387f56526257fb165c8912d6';
const apps = [
  { packageName: '@goto/api', directory: 'apps/api', version: '0.1.0' },
  { packageName: '@goto/nuxt-app', directory: 'apps/nuxt', version: '0.1.0' },
  { packageName: '@goto/vite-app', directory: 'apps/vite', version: '0.1.0' }
];
const docker = (...args: string[]) => checked('docker', args).trim();

const rehearse = async (registry: string, builder: string, evidence: string, fixture: string) => {
  const write = (file: string, text: string) => writeFileSync(join(evidence, file), text);
  const save = (file: string, value: unknown) => write(file, `${JSON.stringify(value, null, 2)}\n`);
  const remote = join(fixture, 'remote.git');
  const checkout = join(fixture, 'candidate');
  const scratch = join(fixture, 'scratch');
  const bin = join(fixture, 'bin');
  const preparation = join(evidence, 'candidate.json');
  const receipts = join(evidence, 'receipts');
  for (const directory of [bin, receipts, scratch]) mkdirSync(directory);

  const git = (...args: string[]) => checked('git', args, checkout).trimEnd();
  checked('git', ['init', '--quiet', '--bare', '--initial-branch=main', remote]);
  checked('git', ['--git-dir', remote, 'fetch', '--quiet', '--no-tags', root, `${sourceSha}:refs/heads/main`]);
  checked('git', ['clone', '--quiet', '--no-local', remote, checkout]);
  symlinkSync(join(root, 'node_modules'), join(checkout, 'node_modules'), 'dir');

  const commands = ['--silent', join(root, 'ci-cd/release.ts'), '--source-sha', sourceSha];
  const vpx = join(root, 'node_modules/.bin/vpx');
  const prepared = run(vpx, [...commands, '--prepare', '--onboarding-sha', onboardingSha], checkout);
  write('prepare.stderr.log', prepared.stderr);
  write('candidate.json', prepared.stdout);
  assert.equal(prepared.status, 0, prepared.stderr);
  const candidate: { status: string; sourceSha: string; candidateSha: string; apps: typeof apps } = JSON.parse(
    prepared.stdout
  );
  assert.equal(candidate.status, 'release');
  assert.equal(candidate.sourceSha, sourceSha);
  assert.deepEqual(candidate.apps, apps);
  const { candidateSha } = candidate;
  assert.equal(git('rev-list', '--parents', '-n', '1', 'HEAD'), `${candidateSha} ${sourceSha}`);

  const snapshot = () => ({
    head: git('rev-parse', 'HEAD'),
    headRef: git('symbolic-ref', 'HEAD'),
    localRefs: git('show-ref'),
    remoteRefs: git('ls-remote', '--sort=refname', '--refs', 'origin'),
    index: sha256(readFileSync(join(checkout, '.git/index'))),
    checkout: git('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none')
  });
  const before = snapshot();
  assert.equal(before.checkout, '');
  assert.equal(before.remoteRefs, `${sourceSha}\trefs/heads/main`);
  save('git-before.json', before);

  const prefix = `rehearsal-${randomUUID().slice(0, 12)}`;
  const namespace = `${registry}/${prefix}`;
  const images = apps.map((app) => ({
    ...app,
    repository: `${namespace}/${app.packageName.slice(1)}`,
    candidateTag: `candidate-${candidateSha}`
  }));
  const [api, nuxt, vite] = images;
  const shim = '#!/bin/sh\nexec "$REHEARSAL_NODE" "$REHEARSAL_TOOL" "${0##*/}" "$@"\n';
  for (const tool of ['docker', 'crane']) writeFileSync(join(bin, tool), shim, { mode: 0o700 });
  const imageEnv = {
    ...env,
    PATH: [bin, env.PATH].join(delimiter),
    TMPDIR: scratch,
    REHEARSAL_REAL_PATH: env.PATH,
    REHEARSAL_TOOL: fileURLToPath(new URL('./faultTool.ts', import.meta.url)),
    REHEARSAL_NODE: process.execPath,
    REHEARSAL_API_REFERENCE: tagReference(api)
  };
  const attempt = (
    mode: string,
    trace: string[],
    failure?: RegExp,
    registryNamespace = namespace,
    receiptDir = receipts
  ) => {
    const report = join(evidence, `${mode}.tools.log`);
    write(`${mode}.tools.log`, '');
    console.error(`Running ${mode} against ${registryNamespace}.`);
    const result = run(
      vpx,
      [
        ...commands,
        '--images',
        preparation,
        '--registry-namespace',
        registryNamespace,
        '--receipt-dir',
        receiptDir,
        '--builder',
        builder
      ],
      checkout,
      { ...imageEnv, REHEARSAL_MODE: mode, REHEARSAL_TRACE: report }
    );
    write(`${mode}.stdout`, result.stdout);
    write(`${mode}.stderr.log`, result.stderr);
    const after = snapshot();
    save(`${mode}.git.json`, after);
    assert.deepEqual(after, before, `Git state changed during ${mode}`);
    assert.deepEqual(readdirSync(scratch), [], `Temporary context remained after ${mode}`);
    if (failure) {
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, failure);
    } else {
      assert.equal(result.status, 0, result.stderr);
    }
    assert.deepEqual(readFileSync(report, 'utf8').trim().split('\n').filter(Boolean), trace);
    return result.stdout;
  };
  const checkReceipts = async (expected: typeof images) => {
    const files = readdirSync(receipts);
    assert.equal(files.length, expected.length);
    return Promise.all(
      expected.map(async (image): Promise<Image> => {
        const key = sha256(tagReference(image)) + '.json';
        assert(files.includes(key), `Missing receipt for ${tagReference(image)}`);
        const data = readFileSync(join(receipts, key), 'utf8');
        assert(data.length < 1024, `Unexpectedly large receipt for ${tagReference(image)}`);
        const { digest } = JSON.parse(data) as { digest: string };
        assert.match(digest, /^sha256:[0-9a-f]{64}$/);
        assert.deepEqual(JSON.parse(data), { candidateSha, ...image, digest });
        assert.equal(
          await lookup(image.repository, digest),
          digest,
          `Missing registry image for ${tagReference(image)}`
        );
        return { ...image, digest };
      })
    );
  };

  attempt('second-build', ['build api', 'tag api', 'build nuxt'], /Docker Buildx exited with 86/);
  const [first] = await checkReceipts([api]);
  assert.equal(await lookup(api.repository, api.candidateTag), first.digest);
  assert.equal(await lookup(nuxt.repository, nuxt.candidateTag), undefined);

  attempt('interrupted-tag', ['build nuxt', 'tag nuxt-app'], /The tag is still absent after publication/);
  const [resumed, interrupted] = await checkReceipts([api, nuxt]);
  assert.deepEqual(resumed, first);
  assert.equal(await lookup(api.repository, api.candidateTag), first.digest);
  assert.equal(await lookup(nuxt.repository, nuxt.candidateTag), undefined);

  attempt(
    'digest-mismatch',
    ['tag nuxt-app', 'build vite', 'tag vite-app', 'resolve vite-app', 'resolve vite-app', 'mismatch vite-app'],
    /during final candidate image verification.*Verification resolved digest/
  );
  const verified = await checkReceipts(images);
  assert.deepEqual(verified.slice(0, 2), [first, interrupted]);
  const hashes = await Promise.all(
    verified.map(async (image) => {
      const digest = await lookup(image.repository, image.candidateTag);
      assert.equal(digest, image.digest);
      return { tag: tagReference(image), digest };
    })
  );
  save('registry-digests.json', hashes);

  const stdout = attempt('retry', []);
  assert.deepEqual(JSON.parse(stdout), { status: 'release', sourceSha, candidateSha, images: verified });
  assert.deepEqual(await checkReceipts(images), verified);

  // Stage the same expected image and a conflicting tag in a separate disposable namespace.
  const conflictNamespace = `${namespace}-conflict`;
  const conflictRepo = `${conflictNamespace}/goto/vite-app`;
  const conflictingImage = { ...verified[2], repository: conflictRepo };
  checked('crane', ['copy', reference(verified[2]), `${conflictRepo}:fixture-image`]);
  checked('crane', ['copy', reference(first), tagReference(conflictingImage)]);
  const conflictingDigest = await lookup(conflictRepo, vite.candidateTag);
  assert.equal(conflictingDigest, first.digest);
  assert.notEqual(conflictingDigest, conflictingImage.digest);
  assert.equal(await lookup(conflictRepo, conflictingImage.digest), conflictingImage.digest);
  const conflictReceipts = join(evidence, 'conflict-receipts');
  mkdirSync(conflictReceipts);
  save(`conflict-receipts/${sha256(tagReference(conflictingImage))}.json`, { candidateSha, ...conflictingImage });
  attempt('conflict', [], /existing tag digest .* conflicts with build digest/, conflictNamespace, conflictReceipts);
  const afterConflict = await lookup(conflictRepo, vite.candidateTag);
  assert.equal(afterConflict, conflictingDigest);
  save('conflict-digest.json', {
    tag: tagReference(conflictingImage),
    before: conflictingDigest,
    after: afterConflict
  });

  await verifyRuntimeImages(docker, verified.map(reference), prefix, evidence);
  process.stdout.write(stdout);
};

const { values } = parseArgs({
  options: {
    scenario: { type: 'string', default: 'images' },
    revision: { type: 'string' },
    registry: { type: 'string' },
    builder: { type: 'string' },
    'evidence-dir': { type: 'string' }
  }
});
const { scenario, revision, registry, builder, 'evidence-dir': evidenceDir } = values;
assert(
  registry && /^127\.0\.0\.1:\d{1,5}$/.test(registry) && builder && evidenceDir,
  'Use --registry 127.0.0.1:<port> --builder <name> --evidence-dir <empty directory>.'
);
assert(
  ['images', 'stable', 'hotfix', 'delivery', 'smoke'].includes(scenario),
  'Use --scenario images, stable, hotfix, delivery or smoke.'
);
assert(revision === undefined || scenario === 'smoke', '--revision requires --scenario smoke.');
const evidence = realpathSync(evidenceDir);
assert.deepEqual(readdirSync(evidence), [], 'The evidence directory must be empty.');
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'goto-release-rehearsal-')));
try {
  if (scenario === 'stable') {
    const { rehearseStable } = await import('./stable.ts');
    await rehearseStable(registry, builder, evidence, fixture);
  } else if (scenario === 'hotfix' || scenario === 'delivery') {
    const { rehearseHotfix } = await import('./hotfix.ts');
    await rehearseHotfix(registry, builder, evidence, fixture, scenario === 'delivery');
  } else if (scenario === 'smoke') {
    const { rehearseSmoke } = await import('./smoke.ts');
    await rehearseSmoke(registry, builder, evidence, fixture, revision);
  } else {
    await rehearse(registry, builder, evidence, fixture);
  }
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
