import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { formatReleaseTag, parseReleaseTagAnnotation } from './evidence.ts';
import { gitIn, requireSha } from './history.ts';
import type { HotfixTagEvidence, HotfixVersionPlan } from './hotfixPlan.ts';
import { parseHotfixVersion } from './hotfixVersions.ts';
import type { Git } from './manifests.ts';
import type { verifyPublicationInputs } from './publicationInputs.ts';

type VerifiedRelease = Extract<Awaited<ReturnType<typeof verifyPublicationInputs>>, { status: 'release' }>;
export type PublicationRelease = Pick<VerifiedRelease, 'sourceSha' | 'candidateSha' | 'gitTags'> & {
  hotfix?: Pick<
    HotfixVersionPlan,
    'branchRef' | 'baseTag' | 'baseTagSha' | 'baseSha' | 'packageName' | 'baseVersion' | 'version'
  >;
  priorHotfixTags?: readonly HotfixTagEvidence[];
  images: readonly Pick<VerifiedRelease['images'][number], 'repository' | 'digest'>[];
};
type Options = { cwd: string; remote?: string };
type Status = 'fresh' | 'completed' | 'stale';
type TransportGit = (action: string, ...args: string[]) => string;
type Inspection = { status: Status; branchRef: string; branchSha: string };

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

const readRemoteRefs = (git: TransportGit, address: string, refs: readonly string[]) => {
  const lines = git(
    'read publication refs',
    '-c',
    'protocol.version=2',
    'ls-remote',
    '--refs',
    '--symref',
    '--',
    address,
    ...refs
  );
  const snapshot = new Map<string, string>();
  for (const line of lines.trimEnd().split('\n').filter(Boolean)) {
    const [sha, ref, extra] = line.split('\t');
    if (!ref || extra !== undefined) throw new Error('Could not read the remote publication refs.');
    // Git's patterns can also match the suffix of an unrelated ref name.
    if (!refs.includes(ref)) continue;
    if (sha.startsWith('ref: ')) throw new Error(`Remote publication ref ${ref} must be a direct ref.`);
    if (snapshot.has(ref)) throw new Error(`Git advertised multiple values for ${ref}.`);
    requireSha(ref, sha);
    snapshot.set(ref, sha);
  }
  return snapshot;
};

const verifyTag = (
  git: Git,
  sha: string,
  name: string,
  candidateSha: string,
  image: PublicationRelease['images'][number]
) => {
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

const inspectPublication = (
  release: PublicationRelease,
  {
    cwd,
    remote,
    git,
    address,
    transportGit,
    transportEnvironment
  }: {
    cwd: string;
    remote: string;
    git: Git;
    address: string;
    transportGit: TransportGit;
    transportEnvironment: NodeJS.ProcessEnv;
  }
): Inspection => {
  const { sourceSha, candidateSha, hotfix, priorHotfixTags = [] } = release;
  const branchRef = hotfix?.branchRef ?? mainRef;
  const tagRefs = release.gitTags.map((tag) => `refs/tags/${tag}`);
  const baseRefs = hotfix
    ? [hotfix.baseVersion, `v${hotfix.baseVersion}`].map(
        (version) => `refs/tags/${formatReleaseTag(hotfix.packageName, version)}`
      )
    : [];
  const priorTagRefs = priorHotfixTags.map(({ name }) => `refs/tags/${name}`);
  const snapshot = readRemoteRefs(transportGit, address, [branchRef, ...tagRefs, ...baseRefs, ...priorTagRefs]);
  const branchSha = snapshot.get(branchRef);
  if (!branchSha) throw new Error(`Could not read ${branchRef} for Git remote ${JSON.stringify(remote)}.`);
  if (hotfix) {
    const baseRef = `refs/tags/${hotfix.baseTag}`;
    const baseTagSha = snapshot.get(baseRef);
    if (!baseTagSha || baseTagSha !== hotfix.baseTagSha) {
      throw new Error(`Remote base tag ${hotfix.baseTag} must match the verified hotfix base tag object.`);
    }
    if (baseRefs.every((ref) => snapshot.has(ref))) {
      throw new Error(`Ambiguous remote hotfix base tags ${baseRefs.join(' and ')}.`);
    }
    const version = hotfix.version && parseHotfixVersion(hotfix.version);
    if (!version || priorHotfixTags.length !== version.counter - 1) {
      throw new Error(`Hotfix ${hotfix.version} requires its verified prior hotfix tags.`);
    }
    for (const [index, { name, objectSha }] of priorHotfixTags.entries()) {
      const expected = formatReleaseTag(hotfix.packageName, `${version.targetVersion}-hotfix.${index + 1}`);
      const remoteSha = snapshot.get(priorTagRefs[index]);
      if (!remoteSha || name !== expected || remoteSha !== objectSha) {
        throw new Error(`Remote prior hotfix tag ${expected} must match the verified hotfix tag object.`);
      }
    }
  }

  const hasPlannedTags = tagRefs.some((ref) => snapshot.has(ref));
  const fresh = branchSha === sourceSha && !hasPlannedTags;
  if (!hotfix && fresh) return { status: 'fresh', branchRef, branchSha };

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
      `read the first-parent history of ${branchRef}`,
      'rev-list',
      '--first-parent',
      branchSha,
      '--'
    )
      .trimEnd()
      .split('\n');
    if (firstParents[0] !== branchSha) throw new Error(`Remote ${branchRef} must point directly to a commit.`);
    const candidateIndex = firstParents.indexOf(candidateSha);
    if (hotfix && (fresh || candidateIndex !== -1)) {
      const sourceIndex = fresh ? 0 : candidateIndex + 1;
      if (firstParents[sourceIndex] !== sourceSha) {
        throw new Error(`Remote hotfix candidate ${candidateSha} must follow source ${sourceSha} on ${branchRef}.`);
      }
      if (firstParents.indexOf(hotfix.baseSha) <= sourceIndex) {
        throw new Error(`Remote hotfix base tag ${hotfix.baseTag} must be on the source's first-parent history.`);
      }
      if (fresh) return { status: 'fresh', branchRef, branchSha };
    }
    if (candidateIndex === -1) {
      if (reader('rev-parse', '--is-shallow-repository').trim() === 'true') {
        throw new Error(`Could not read complete first-parent history of remote ${branchRef}.`);
      }
      if (!hasPlannedTags) return { status: 'stale', branchRef, branchSha };
      throw new Error(
        `Remote release tags exist, but candidate ${candidateSha} is absent from the first-parent history of ${branchRef}.`
      );
    }
    for (const [index, ref] of tagRefs.entries()) {
      const name = release.gitTags[index];
      const sha = snapshot.get(ref);
      if (!sha) throw new Error(`Remote release candidate ${candidateSha} is missing planned tag ${name}.`);
      verifyTag(reader, sha, name, candidateSha, release.images[index]);
    }
    return { status: 'completed', branchRef, branchSha };
  } finally {
    rmSync(objects, { recursive: true, force: true });
  }
};

export const openPublicationRemote = ({ cwd, remote = 'origin' }: Options) => {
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
  const [pushUrl] = pushUrls;
  if (pushUrls.length !== 1 || !pushUrl) {
    throw new Error(`Git remote ${JSON.stringify(remote)} must have one push destination.`);
  }
  const id = randomUUID();
  const address = `goto-publication-${id}`;
  const alias = `goto-publication:${id}`;
  // Pin the resolved URL and use a remote without tracking refspecs or mirror settings.
  const configIndex = Number(environment.GIT_CONFIG_COUNT ?? '0');
  const transportEnvironment = {
    ...environment,
    GIT_CONFIG_COUNT: String(configIndex + 3),
    [`GIT_CONFIG_KEY_${configIndex}`]: `url.${pushUrl}.insteadOf`,
    [`GIT_CONFIG_VALUE_${configIndex}`]: alias,
    [`GIT_CONFIG_KEY_${configIndex + 1}`]: `remote.${address}.url`,
    [`GIT_CONFIG_VALUE_${configIndex + 1}`]: alias,
    [`GIT_CONFIG_KEY_${configIndex + 2}`]: `remote.${address}.pushurl`,
    [`GIT_CONFIG_VALUE_${configIndex + 2}`]: alias
  };
  const withTransportEnvironment = (overrides: NodeJS.ProcessEnv): TransportGit => {
    const run = gitIn(cwd, { ...transportEnvironment, ...overrides });
    return (action, ...args) => readRemote(run, remote, action, ...args);
  };
  const transportGit = withTransportEnvironment({});
  return {
    git,
    address,
    remote,
    pushUrl,
    transportGit,
    withTransportEnvironment,
    inspect: (release: PublicationRelease) =>
      inspectPublication(release, { cwd, remote, git, address, transportGit, transportEnvironment })
  };
};

export const inspectRemoteRelease = (release: PublicationRelease, options: Options) => {
  const inspection = openPublicationRemote(options).inspect(release);
  return release.hotfix ? inspection : { status: inspection.status, mainSha: inspection.branchSha };
};
