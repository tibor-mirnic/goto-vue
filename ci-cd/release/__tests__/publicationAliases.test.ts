import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import { formatReleaseCommit, formatReleaseTag, formatReleaseTagAnnotation } from '../evidence.ts';
import { inspectTrustedHotfix, readCurrentHotfixOwners, readHotfixContext } from '../hotfixContext.ts';
import { candidateTagRegistry } from '../imageRegistry.ts';
import { saveCandidateImageReceipt } from '../imageTag.ts';
import { publishReleaseWithAliases } from '../publication.ts';

const registryNamespace = 'registry.example/team';
const apps = [
  { packageName: '@demo/api', directory: 'apps/service', version: '1.1.0' },
  { packageName: '@demo/web', directory: 'apps/frontend', version: '1.2.3' }
];
const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
let fixture: string;
let cwd: string;
let remote: string;
let receiptDirectory: string;
let tags: Map<string, string>;

const git = (directory: string, ...args: string[]) =>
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
    { cwd: directory, encoding: 'utf8', env: gitEnvironment, stdio: ['ignore', 'pipe', 'pipe'] }
  ).trimEnd();

const commit = (message: string) => {
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-qm', message);
  return git(cwd, 'rev-parse', 'HEAD');
};

const writeManifest = ({ directory, packageName }: (typeof apps)[number], version: string) => {
  mkdirSync(join(cwd, directory), { recursive: true });
  writeFileSync(join(cwd, directory, 'package.json'), JSON.stringify({ name: packageName, version }));
};

const refs = () => git(remote, 'show-ref');
const addRemote = () => {
  git(fixture, 'clone', '-q', '--bare', '--no-hardlinks', cwd, remote);
  git(cwd, 'remote', 'add', 'origin', remote);
};

const prepareCandidate = (selected: typeof apps, sourceSha: string) => {
  git(cwd, 'switch', '-q', '--detach', sourceSha);
  for (const app of selected) writeManifest(app, app.version);
  const message = formatReleaseCommit(
    selected.map(({ packageName, version }) => ({ packageName, proposedVersion: version }))
  );
  const candidateSha = commit(message.releaseCommitMessage);
  const gitTags = selected.map(({ packageName, version }) => formatReleaseTag(packageName, version));
  const images = selected.map((app, index) => {
    const repository = `${registryNamespace}/${app.packageName.slice(1)}`;
    const candidateTag = `candidate-${candidateSha}`;
    const digest = `sha256:${String(index + 1).repeat(64)}`;
    tags.set(`${repository}:${candidateTag}`, digest);
    const image = { ...app, repository, candidateTag, digest };
    saveCandidateImageReceipt(receiptDirectory, { ...image, candidateSha });
    return image;
  });
  const metadata = { status: 'release', sourceSha, candidateSha };
  return {
    preparation: { ...metadata, preparationDir: cwd, apps: selected, gitTags, ...message },
    manifest: { ...metadata, images },
    options: { cwd, sourceSha, registryNamespace, receiptDirectory }
  };
};

const prepareStable = (selected = apps) => {
  for (const app of selected) writeManifest(app, '1.0.0');
  const sourceSha = commit('fix: count queued jobs');
  addRemote();
  return prepareCandidate(selected, sourceSha);
};

const publish = ({ preparation, manifest, options }: ReturnType<typeof prepareStable>) =>
  publishReleaseWithAliases(JSON.stringify(preparation), JSON.stringify(manifest), options);

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), 'release-version-aliases-')));
  cwd = join(fixture, 'checkout');
  remote = join(fixture, 'publication.git');
  receiptDirectory = join(fixture, 'receipts');
  mkdirSync(cwd);
  mkdirSync(receiptDirectory);
  git(cwd, 'init', '-qb', 'main');
  tags = new Map();
  vi.spyOn(candidateTagRegistry, 'resolve').mockImplementation(async (repository, tag) =>
    tags.get(`${repository}:${tag}`)
  );
  vi.spyOn(candidateTagRegistry, 'publish').mockImplementation(async (repository, tag, digest) => {
    tags.set(`${repository}:${tag}`, digest);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(fixture, { recursive: true, force: true });
});

test('resumes the original digests after the second alias write is interrupted and main advances', async () => {
  const attempt = prepareStable();
  const { candidateSha, sourceSha, images } = attempt.manifest;
  const [first, second] = images;
  const [firstTag, secondTag] = attempt.preparation.gitTags;
  const writes = vi.mocked(candidateTagRegistry.publish);
  const save = writes.getMockImplementation()!;
  writes
    .mockImplementationOnce(async (repository, version, digest) => {
      expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(candidateSha);
      for (const [index, name] of attempt.preparation.gitTags.entries()) {
        const image = images[index];
        const ref = `refs/tags/${name}`;
        expect(git(remote, 'rev-parse', `${ref}^{}`)).toBe(candidateSha);
        expect(git(remote, 'cat-file', 'tag', ref)).toContain(`Image: ${image.repository}@${image.digest}`);
      }
      await save(repository, version, digest);
    })
    .mockRejectedValueOnce(new Error('The second alias write was interrupted.'));

  await expect(publish(attempt)).rejects.toThrow(`${second.repository}:${second.version}`);
  expect(tags.get(`${first.repository}:${first.version}`)).toBe(first.digest);
  expect(tags.has(`${second.repository}:${second.version}`)).toBe(false);
  const next = git(remote, 'commit-tree', `${candidateSha}^{tree}`, '-p', candidateSha, '-m', 'fix: count active jobs');
  git(remote, 'update-ref', 'refs/heads/main', next, candidateSha);
  const remoteRefs = refs();
  writes.mockClear();

  await expect(publish(attempt)).resolves.toEqual({
    status: 'completed',
    sourceSha,
    candidateSha,
    images: [
      { ...first, gitTag: firstTag, versionAlias: `${first.repository}:${first.version}` },
      { ...second, gitTag: secondTag, versionAlias: `${second.repository}:${second.version}` }
    ]
  });
  expect(writes).toHaveBeenCalledExactlyOnceWith(second.repository, second.version, second.digest);
  for (const image of images) {
    expect(tags.get(`${image.repository}:${image.candidateTag}`)).toBe(image.digest);
    expect(tags.get(`${image.repository}:${image.version}`)).toBe(image.digest);
  }
  expect(refs()).toBe(remoteRefs);
});

test('preflights aliases without writing them when Git publication fails', async () => {
  const attempt = prepareStable();
  const previous = refs();
  git(remote, 'config', 'receive.advertiseAtomic', 'false');

  await expect(publish(attempt)).rejects.toThrow(/Git did not confirm atomic publication/);
  expect(vi.mocked(candidateTagRegistry.resolve).mock.calls).toEqual([
    ...attempt.manifest.images.map(({ repository, candidateTag }) => [repository, candidateTag]),
    ...attempt.manifest.images.map(({ repository, version }) => [repository, version])
  ]);
  expect(candidateTagRegistry.publish).not.toHaveBeenCalled();
  expect(refs()).toBe(previous);
});

test('fails before Git publication when the version exceeds the registry tag length limit', async () => {
  const attempt = prepareStable([{ ...apps[0], version: `${'1'.repeat(125)}.0.0` }]);
  const previous = refs();

  await expect(publish(attempt)).rejects.toThrow(/cannot be used as an image version tag/);
  expect(candidateTagRegistry.publish).not.toHaveBeenCalled();
  expect(refs()).toBe(previous);
});

test('keeps all Git refs and aliases unchanged when the second app has a conflicting version alias', async () => {
  const attempt = prepareStable();
  const previous = refs();
  const [first, { repository, version, digest }] = attempt.manifest.images;
  const conflictingDigest = `sha256:${'f'.repeat(64)}`;
  const alias = `${repository}:${version}`;
  tags.set(alias, conflictingDigest);

  await expect(publish(attempt)).rejects.toThrow(new RegExp(`conflicts with .*verified digest ${digest}`));
  expect(refs()).toBe(previous);
  expect(candidateTagRegistry.publish).not.toHaveBeenCalled();
  expect(tags.has(`${first.repository}:${first.version}`)).toBe(false);
  expect(tags.get(alias)).toBe(conflictingDigest);
});

test('prevents Git publication and alias writes when a version lookup is inconclusive', async () => {
  const attempt = prepareStable();
  const previous = refs();
  const [first, { repository, version }] = attempt.manifest.images;
  const alias = `${repository}:${version}`;
  vi.mocked(candidateTagRegistry.resolve).mockImplementation(async (name, tag) => {
    const ref = `${name}:${tag}`;
    if (ref === alias) throw new Error('The registry is unreachable.');
    return tags.get(ref);
  });

  await expect(publish(attempt)).rejects.toThrow(`${alias}. Error: The registry is unreachable.`);
  expect(refs()).toBe(previous);
  expect(candidateTagRegistry.publish).not.toHaveBeenCalled();
  expect(tags.has(`${first.repository}:${first.version}`)).toBe(false);
  expect(tags.has(alias)).toBe(false);
});

test('detects a conflicting alias that appears after preflight and preserves publication evidence', async () => {
  const attempt = prepareStable(apps.slice(0, 1));
  const { candidateSha, sourceSha, images } = attempt.manifest;
  const [{ repository, version, digest }] = images;
  const [gitTag] = attempt.preparation.gitTags;
  const alias = `${repository}:${version}`;
  const conflictingDigest = `sha256:${'f'.repeat(64)}`;
  const branchTips: string[] = [];
  vi.mocked(candidateTagRegistry.resolve).mockImplementation(async (name, tag) => {
    const ref = `${name}:${tag}`;
    if (ref === alias) {
      const branchTip = git(remote, 'rev-parse', 'refs/heads/main');
      branchTips.push(branchTip);
      if (branchTip === candidateSha) tags.set(alias, conflictingDigest);
    }
    return tags.get(ref);
  });

  await expect(publish(attempt)).rejects.toThrow(`conflicts with Git's verified digest ${digest}`);
  expect(branchTips).toEqual([sourceSha, candidateSha]);
  expect(git(remote, 'rev-parse', 'refs/heads/main', `refs/tags/${gitTag}^{}`)).toBe(
    `${candidateSha}\n${candidateSha}`
  );
  expect(candidateTagRegistry.publish).not.toHaveBeenCalled();
  expect(tags.get(alias)).toBe(conflictingDigest);
});

test('accepts a matching version alias during fresh publication without rewriting it', async () => {
  const attempt = prepareStable();
  const [first, second] = attempt.manifest.images;
  const alias = `${first.repository}:${first.version}`;
  tags.set(alias, first.digest);

  await expect(publish(attempt)).resolves.toMatchObject({ status: 'completed' });
  expect(candidateTagRegistry.publish).toHaveBeenCalledExactlyOnceWith(
    second.repository,
    second.version,
    second.digest
  );
  expect(tags.get(alias)).toBe(first.digest);
});

test('confirms an alias after its write response is lost', async () => {
  const attempt = prepareStable(apps.slice(0, 1));
  const writes = vi.mocked(candidateTagRegistry.publish);
  const save = writes.getMockImplementation()!;
  writes.mockImplementationOnce(async (...args) => {
    await save(...args);
    throw new Error('The write response was lost.');
  });

  await expect(publish(attempt)).resolves.toMatchObject({ status: 'completed' });
  const [{ repository, version, digest }] = attempt.manifest.images;
  expect(writes).toHaveBeenCalledExactlyOnceWith(repository, version, digest);
  expect(tags.get(`${repository}:${version}`)).toBe(digest);
});

test.each(['candidateTag', 'version'] as const)(
  'rechecks the first app %s after publishing later aliases',
  async (key) => {
    const attempt = prepareStable();
    const [first, second] = attempt.manifest.images;
    const driftedTag = `${first.repository}:${first[key]}`;
    const writes = vi.mocked(candidateTagRegistry.publish);
    const save = writes.getMockImplementation()!;
    writes.mockImplementation(async (repository, version, digest) => {
      await save(repository, version, digest);
      if (repository === second.repository) tags.set(driftedTag, `sha256:${'f'.repeat(64)}`);
    });

    await expect(publish(attempt)).rejects.toThrow(`Could not verify published image tag ${driftedTag}`);
    expect(writes).toHaveBeenCalledTimes(2);
  }
);

test.each(['fresh', 'historical'] as const)('publishes the exact %s hotfix alias', async (mode) => {
  const [, web] = apps;
  const { packageName, directory } = web;
  const repository = `${registryNamespace}/${packageName.slice(1)}`;
  const baseVersion = '1.4.2';
  const targetVersion = '1.4.3';
  const version = `${targetVersion}-hotfix.1`;
  const baseTag = `${packageName}-${baseVersion}`;
  const branchRef = 'refs/heads/customer-recovery';
  const activeBranches = [{ packageName, branchRef, targetVersion }];
  const historical = mode === 'historical';
  const stable = new Map([
    [`${repository}:${baseVersion}`, `sha256:${'a'.repeat(64)}`],
    [`${repository}:${targetVersion}`, `sha256:${'b'.repeat(64)}`]
  ]);
  for (const [tag, digest] of stable) tags.set(tag, digest);

  writeFileSync(join(cwd, '.dockerignore'), '.npmrc\n');
  writeManifest(web, '1.4.1');
  commit('build: establish the workspace');
  writeManifest(web, baseVersion);
  const { releaseCommitMessage } = formatReleaseCommit([{ packageName, proposedVersion: baseVersion }]);
  const baseSha = commit(releaseCommitMessage);
  const baseAnnotation = formatReleaseTagAnnotation({
    repository,
    digest: stable.get(`${repository}:${baseVersion}`)!
  });
  git(cwd, 'tag', '-a', baseTag, '-m', baseAnnotation, baseSha);
  const baseTagSha = git(cwd, 'rev-parse', `refs/tags/${baseTag}`);
  git(cwd, 'switch', '-qc', 'customer-recovery');
  if (historical) writeFileSync(join(cwd, '.npmrc'), 'engine-strict=true\n');
  else writeFileSync(join(cwd, directory, 'index.ts'), 'export const retries = 2;\n');
  const sourceSha = commit('fix: retry interrupted jobs');
  addRemote();

  const contextPath = join(fixture, 'hotfix-context.json');
  const context = { baseTag, baseTagSha, activeBranches };
  writeFileSync(contextPath, JSON.stringify(context));
  const { plan } = inspectTrustedHotfix(cwd, readHotfixContext(contextPath, sourceSha, branchRef));
  expect(plan.status).toBe(historical ? 'no-release' : 'release');
  const attempt = prepareCandidate([{ ...web, version }], sourceSha);
  const { candidateSha, images } = attempt.manifest;
  const [image] = images;
  const { digest } = image;
  const gitTag = `${packageName}-${version}`;
  const versionAlias = `${repository}:${version}`;
  const tagRef = `refs/tags/${gitTag}`;
  const expected = { ...plan, status: 'release', gitTag, version, candidateSha };
  writeFileSync(contextPath, JSON.stringify({ ...context, candidateSha }));
  const ownersPath = join(fixture, 'hotfix-owners.json');
  writeFileSync(ownersPath, JSON.stringify({ activeBranches }));
  const hotfixAttempt = {
    preparation: { ...attempt.preparation, hotfix: expected },
    manifest: { ...attempt.manifest, hotfix: expected },
    options: {
      ...attempt.options,
      hotfix: readHotfixContext(contextPath, sourceSha, branchRef),
      readCurrentHotfixOwners: () => readCurrentHotfixOwners(ownersPath)
    }
  };

  if (historical) {
    git(cwd, 'tag', '-a', gitTag, '-m', formatReleaseTagAnnotation(image), candidateSha);
    git(cwd, 'update-ref', branchRef, candidateSha, sourceSha);
    const previous = refs();
    await expect(publish(hotfixAttempt)).rejects.toThrow(/published hotfix tag.*verified/i);
    expect(refs()).toBe(previous);
    expect(candidateTagRegistry.publish).not.toHaveBeenCalled();
    git(cwd, 'push', 'origin', `${candidateSha}:${branchRef}`, tagRef);
  }

  await expect(publish(hotfixAttempt)).resolves.toMatchObject({
    status: 'completed',
    images: [{ ...images[0], gitTag, versionAlias }]
  });
  expect(candidateTagRegistry.publish).toHaveBeenCalledExactlyOnceWith(repository, version, digest);
  expect(tags.get(versionAlias)).toBe(digest);
  for (const [tag, previous] of stable) expect(tags.get(tag)).toBe(previous);
  expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(baseSha);
  expect(git(remote, 'rev-parse', `refs/tags/${baseTag}`)).toBe(plan.baseTagSha);
  expect(git(remote, 'rev-parse', branchRef, `${tagRef}^{}`)).toBe(`${candidateSha}\n${candidateSha}`);
  const tag = git(remote, 'cat-file', 'tag', tagRef);
  const expectedAnnotation = historical
    ? formatReleaseTagAnnotation(image)
    : `${formatReleaseTagAnnotation(image)}\nHotfix-Impact-Policy: 2`;
  expect(tag.split('\n\n')[1]).toBe(expectedAnnotation);
});

test('returns no-release without a checkout, registry or receipts', async () => {
  const sourceSha = 'a'.repeat(40);
  const manifest = { status: 'no-release', sourceSha };
  const preparation = {
    ...manifest,
    apps: [],
    gitTags: [],
    releaseCommitSubject: null,
    releaseCommitMessage: null
  };

  await expect(
    publishReleaseWithAliases(JSON.stringify(preparation), JSON.stringify(manifest), {
      cwd: join(fixture, 'absent'),
      sourceSha
    })
  ).resolves.toEqual(manifest);
  expect(candidateTagRegistry.resolve).not.toHaveBeenCalled();
  expect(candidateTagRegistry.publish).not.toHaveBeenCalled();
});
