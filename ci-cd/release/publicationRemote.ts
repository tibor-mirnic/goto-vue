import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseReleaseTagAnnotation } from './evidence.ts';
import { gitIn, requireSha } from './history.ts';
import type { Git } from './manifests.ts';
import type { verifyPublicationInputs } from './publicationInputs.ts';

type VerifiedRelease = Extract<Awaited<ReturnType<typeof verifyPublicationInputs>>, { status: 'release' }>;
type Release = Pick<VerifiedRelease, 'sourceSha' | 'candidateSha' | 'gitTags'> & {
  images: readonly Pick<VerifiedRelease['images'][number], 'repository' | 'digest'>[];
};
type Options = { cwd: string; remote?: string };
type Status = 'fresh' | 'completed' | 'stale';

const mainRef = 'refs/heads/main';
const localGitEnvironment = {
  GIT_DIR: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_NAMESPACE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_SHALLOW_FILE: undefined
};

const readRemote = (git: Git, remote: string, action: string, ...args: string[]) => {
  try {
    return git(...args);
  } catch {
    // Git errors can include a URL carrying credentials.
    throw new Error(`Could not ${action} for Git remote ${JSON.stringify(remote)}.`);
  }
};

const readRemoteRefs = (git: Git, remote: string, address: string, refs: readonly string[]) => {
  const lines = readRemote(git, remote, 'read publication refs', 'ls-remote', '--refs', '--', address, ...refs);
  const snapshot = new Map<string, string>();
  for (const line of lines.trimEnd().split('\n').filter(Boolean)) {
    const [sha, ref, extra] = line.split('\t');
    if (!ref || extra !== undefined) throw new Error('Could not read the remote publication refs.');
    // Git's patterns can also match the suffix of an unrelated ref name.
    if (!refs.includes(ref)) continue;
    if (snapshot.has(ref)) throw new Error(`Git advertised multiple values for ${ref}.`);
    requireSha(ref, sha);
    snapshot.set(ref, sha);
  }
  return snapshot;
};

const verifyTag = (git: Git, sha: string, name: string, candidateSha: string, image: Release['images'][number]) => {
  if (git('cat-file', '-t', sha).trim() !== 'tag') {
    throw new Error(`Remote tag ${name} must be annotated.`);
  }
  const [header, ...annotation] = git('cat-file', 'tag', sha).split('\n\n');
  const [object, type, tag] = header.split('\n');
  if (object !== `object ${candidateSha}` || type !== 'type commit') {
    throw new Error(`Remote tag ${name} must point directly to candidate ${candidateSha}.`);
  }
  if (tag !== `tag ${name}`) throw new Error(`Remote tag ${name} must match its annotated tag object's name.`);
  const actual = parseReleaseTagAnnotation(annotation.join('\n\n'));
  if (actual?.repository !== image.repository || actual.digest !== image.digest) {
    throw new Error(`Remote tag ${name} must contain the verified image ${image.repository}@${image.digest}.`);
  }
};

export const inspectRemoteRelease = (
  release: Release,
  { cwd, remote = 'origin' }: Options
): { status: Status; mainSha: string } => {
  const environment: NodeJS.ProcessEnv = { ...process.env, ...localGitEnvironment };
  const git = gitIn(cwd, environment);
  const pushUrls = readRemote(
    git,
    remote,
    'read the push destination',
    'remote',
    'get-url',
    '--push',
    '--all',
    '--',
    remote
  )
    .replace(/\n$/, '')
    .split('\n');
  if (pushUrls.length !== 1 || !pushUrls[0])
    throw new Error(`Git remote ${JSON.stringify(remote)} must have one push destination.`);
  const address = `goto-publication:${randomUUID()}`;
  // Git has already applied the push URL rewrites. Pass that URL in the environment so Git resolves it only once.
  const configIndex = Number(environment.GIT_CONFIG_COUNT ?? '0');
  const transportEnvironment = {
    ...environment,
    GIT_CONFIG_COUNT: String(configIndex + 1),
    [`GIT_CONFIG_KEY_${configIndex}`]: `url.${pushUrls[0]}.insteadOf`,
    [`GIT_CONFIG_VALUE_${configIndex}`]: address
  };
  const tagRefs = release.gitTags.map((tag) => `refs/tags/${tag}`);
  const snapshot = readRemoteRefs(gitIn(cwd, transportEnvironment), remote, address, [mainRef, ...tagRefs]);
  const mainSha = snapshot.get(mainRef);
  if (!mainSha) throw new Error(`Could not read ${mainRef} for Git remote ${JSON.stringify(remote)}.`);

  const { sourceSha, candidateSha } = release;
  if (mainSha === sourceSha && snapshot.size === 1) return { status: 'fresh', mainSha };

  const objects = mkdtempSync(join(tmpdir(), 'goto-publication-objects-'));
  try {
    const localObjects = git('rev-parse', '--path-format=absolute', '--git-path', 'objects').replace(/\n$/, '');
    const reader = gitIn(cwd, {
      ...transportEnvironment,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(localObjects),
      GIT_GRAFT_FILE: join(objects, 'grafts'),
      GIT_SHALLOW_FILE: join(objects, 'shallow')
    });
    // Fetch the advertised object IDs so later ref movement cannot mix two states.
    readRemote(
      reader,
      remote,
      'read publication objects',
      'fetch',
      '--no-write-fetch-head',
      '--no-tags',
      '--no-prune',
      '--no-prune-tags',
      '--no-recurse-submodules',
      '--no-auto-maintenance',
      '--no-write-commit-graph',
      '--refmap=',
      '--',
      address,
      ...new Set(snapshot.values())
    );
    const firstParents = readRemote(
      reader,
      remote,
      'read the first-parent history of main',
      'rev-list',
      '--first-parent',
      mainSha,
      '--'
    )
      .trimEnd()
      .split('\n');
    if (firstParents[0] !== mainSha) throw new Error(`Remote ${mainRef} must point directly to a commit.`);
    if (!firstParents.includes(candidateSha)) {
      if (reader('rev-parse', '--is-shallow-repository').trim() === 'true') {
        throw new Error(`Could not read complete first-parent history of remote ${mainRef}.`);
      }
      if (snapshot.size === 1) return { status: 'stale', mainSha };
      throw new Error(
        `Remote release tags exist, but candidate ${candidateSha} is absent from main's first-parent history.`
      );
    }
    for (const [index, ref] of tagRefs.entries()) {
      const name = release.gitTags[index];
      const sha = snapshot.get(ref);
      if (!sha) throw new Error(`Remote release candidate ${candidateSha} is missing planned tag ${name}.`);
      verifyTag(reader, sha, name, candidateSha, release.images[index]);
    }
    return { status: 'completed', mainSha };
  } finally {
    rmSync(objects, { recursive: true, force: true });
  }
};
