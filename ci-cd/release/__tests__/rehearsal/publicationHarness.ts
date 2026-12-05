import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Candidate = {
  status: 'release';
  sourceSha: string;
  candidateSha: string;
  apps: { packageName: string; directory: string; version: string }[];
  releaseCommitSubject: string;
  releaseCommitMessage: string;
  gitTags: string[];
};

export type Image = Candidate['apps'][number] & {
  repository: string;
  repositoryPath?: string;
  candidateTag: string;
  digest: string;
};

export type VerifiedImages = Pick<Candidate, 'status' | 'sourceSha' | 'candidateSha'> & { images: Image[] };

export type PublishedRelease = Pick<Candidate, 'sourceSha' | 'candidateSha'> & {
  status: 'completed';
  stableRef?: string;
  registryNamespace?: string;
  images: (Image & { gitTag: string; versionAlias: string })[];
};

export const root = fileURLToPath(new URL('../../../../', import.meta.url));
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
export const env: NodeJS.ProcessEnv = { ...gitEnv, GIT_OPTIONAL_LOCKS: '0', NODE_DISABLE_COMPILE_CACHE: '1' };

export const run = (tool: string, args: string[], cwd = root, toolEnv: NodeJS.ProcessEnv = env) => {
  const result = spawnSync(tool, args, { cwd, env: toolEnv, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
};

export const checked = (tool: string, args: string[], cwd = root, toolEnv = env) => {
  const result = run(tool, args, cwd, toolEnv);
  assert.equal(result.status, 0, `${tool} ${args.join(' ')}\n${result.stderr}`);
  return result.stdout;
};

export const git = (cwd: string, ...args: string[]) => checked('git', args, cwd).trimEnd();
export const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
export const reference = ({ repository, digest }: Image) => `${repository}@${digest}`;
export const tagReference = ({ repository, candidateTag }: Pick<Image, 'repository' | 'candidateTag'>) =>
  `${repository}:${candidateTag}`;

export const lookup = async (repository: string, selector: string) => {
  const [host, ...path] = repository.split('/');
  assert.match(host, /^127\.0\.0\.1:\d{1,5}$/);
  const mediaTypes = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.docker.distribution.manifest.v2+json'
  ];
  const response = await fetch(`http://${host}/v2/${path.join('/')}/manifests/${selector}`, {
    headers: { Accept: mediaTypes.join(', ') },
    signal: AbortSignal.timeout(10000)
  });
  if (response.status === 404) return undefined;
  assert.equal(response.status, 200, `${response.url} returned HTTP ${response.status}`);
  const digest = `sha256:${sha256(Buffer.from(await response.arrayBuffer()))}`;
  assert.equal(response.headers.get('docker-content-digest'), digest);
  return digest;
};

export const createFaultEnvironment = (bin: string, trace: string, mode: string, extra: NodeJS.ProcessEnv = {}) => {
  mkdirSync(bin, { recursive: true });
  const shim = '#!/bin/sh\nexec "$REHEARSAL_NODE" "$REHEARSAL_TOOL" "${0##*/}" "$@"\n';
  for (const tool of ['docker', 'crane', 'git']) writeFileSync(join(bin, tool), shim, { mode: 0o700 });
  writeFileSync(trace, '');
  return {
    ...env,
    ...extra,
    PATH: [bin, env.PATH].join(delimiter),
    REHEARSAL_REAL_PATH: env.PATH,
    REHEARSAL_TOOL: fileURLToPath(new URL('./faultTool.ts', import.meta.url)),
    REHEARSAL_NODE: process.execPath,
    REHEARSAL_MODE: mode,
    REHEARSAL_TRACE: trace
  };
};

export const checkPublishedGit = (
  remote: string,
  expectedBranchSha: string,
  branchRef: string,
  release: PublishedRelease,
  expectedMessage: string
) => {
  const remoteGit = (...args: string[]) => checked('git', ['--git-dir', remote, ...args]);
  assert.equal(remoteGit('rev-parse', '--verify', branchRef).trim(), expectedBranchSha);
  const { sourceSha, candidateSha, images } = release;
  const commit = remoteGit('cat-file', 'commit', candidateSha);
  const [header, ...message] = commit.split('\n\n');
  assert.deepEqual(
    header.split('\n').filter((line) => line.startsWith('parent ')),
    [`parent ${sourceSha}`]
  );
  assert.equal(message.join('\n\n'), `${expectedMessage}\n`);
  const tags = images.map((image) => {
    const { gitTag, version, packageName } = image;
    assert.equal(gitTag, `${packageName}-${version}`);
    assert(commit.split('\n').includes(`${packageName}:v${version}`));
    const object = remoteGit('rev-parse', '--verify', `refs/tags/${gitTag}`).trim();
    const annotation = remoteGit('cat-file', 'tag', object);
    const [tagHeader, ...tagMessage] = annotation.split('\n\n');
    assert.deepEqual(tagHeader.split('\n').slice(0, 3), [`object ${candidateSha}`, 'type commit', `tag ${gitTag}`]);
    const policy = version.includes('-hotfix.') ? 'Hotfix-Impact-Policy: 2\n' : '';
    assert.equal(tagMessage.join('\n\n'), `Image: ${reference(image)}\n${policy}`);
    return { gitTag, object, annotation };
  });
  return { branchRef, branchSha: expectedBranchSha, candidateSha, commit, tags };
};

export const checkPublished = async (
  remote: string,
  expectedBranchSha: string,
  branchRef: string,
  release: PublishedRelease,
  expectedMessage: string
) => {
  const gitEvidence = checkPublishedGit(remote, expectedBranchSha, branchRef, release, expectedMessage);
  const images = await Promise.all(
    release.images.map(async (image) => {
      const { repository, candidateTag, version, versionAlias, digest } = image;
      assert.equal(versionAlias, `${repository}:${version}`);
      const digests = await Promise.all(
        [candidateTag, version, digest].map((selector) => lookup(repository, selector))
      );
      assert.deepEqual(digests, [digest, digest, digest]);
      const pulls = [reference(image), versionAlias].map((image) => ({
        image,
        output: checked('docker', ['pull', image]).trimEnd()
      }));
      return { ...image, pulls };
    })
  );
  return { ...gitEvidence, images };
};
