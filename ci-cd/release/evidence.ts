import type { HistoryCommit } from './history.ts';
import { isImageRepository } from './imageReference.ts';
import {
  type AppManifest,
  type AppManifests,
  type Git,
  appChangelogPath,
  checkManifestVersionChange,
  createManifestReader,
  readManifest
} from './manifests.ts';
import { formatReleaseTag, packageNamePattern, versionPattern } from './releaseValidation.ts';

export { formatReleaseTag } from './releaseValidation.ts';

const releaseEntry = new RegExp(`^(${packageNamePattern}):v(${versionPattern})$`);
const releaseTag = new RegExp(`^(.+)-v?(${versionPattern})$`);
const releaseTagMarker = /-(?:v|[0-9]+(?:\.|$))/;
const releaseTitle = 'chore: release ';
const countedReleaseTitle = new RegExp(`^${releaseTitle}[0-9]+ apps?$`);

const formatReleaseCommitSubject = (count: number) => `${releaseTitle}${count} ${count === 1 ? 'app' : 'apps'}`;

export const formatReleaseCommit = (apps: readonly { packageName: string; proposedVersion: string }[]) => {
  const releaseCommitSubject = formatReleaseCommitSubject(apps.length);
  const body = apps.map(({ packageName, proposedVersion }) => `${packageName}:v${proposedVersion}`).join('\n');
  return { releaseCommitSubject, releaseCommitMessage: `${releaseCommitSubject}\n\n${body}` };
};

const inlineReleaseEntries = (subject: string) =>
  subject.startsWith(releaseTitle) ? subject.slice(releaseTitle.length).split(', ') : [];

export const hasReleaseCommitTitle = ({ message, subject }: HistoryCommit) => {
  if (countedReleaseTitle.test(message.split('\n', 1)[0])) return true;
  const entries = inlineReleaseEntries(subject);
  return entries.length > 0 && entries.every((entry) => releaseEntry.test(entry));
};

export const hasHotfixReleaseClaim = (
  { message, subject }: HistoryCommit,
  packageName: string,
  targetVersion: string
) => {
  const [title, ...body] = message.split('\n');
  const entries = countedReleaseTitle.test(title) ? body : inlineReleaseEntries(subject);
  const prefix = `${packageName}:v${targetVersion}-hotfix`;
  return entries.some((entry) => entry === prefix || entry.startsWith(`${prefix}.`));
};

const imageAnnotation = /^Image: ([^@\s]+)@(sha256:[0-9a-f]{64})$/;
const historicalImageRepository = /^[a-zA-Z0-9][a-zA-Z0-9.-]*(?::[0-9]+)?(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)+$/;
const hotfixImpactField = 'Hotfix-Impact-Policy';
const currentHotfixImpact = `${hotfixImpactField}: 2`;

type ReleaseImage = { repository: string; digest: string };

export const formatReleaseTagAnnotation = ({ repository, digest }: ReleaseImage) => {
  const line = `Image: ${repository}@${digest}`;
  if (!isImageRepository(repository) || !imageAnnotation.test(line)) {
    throw new Error('Provide an image repository and its sha256 digest for the release tag.');
  }
  return line;
};

export const formatHotfixTagAnnotation = (image: ReleaseImage) =>
  `${formatReleaseTagAnnotation(image)}\n${currentHotfixImpact}`;

export const readHotfixImpactPolicy = (annotation: string, tagName: string) => {
  const fields = annotation.split('\n').filter((line) => line.trimStart().startsWith(`${hotfixImpactField}:`));
  if (fields.length === 0) return 'historical';
  if (fields.length === 1 && fields[0] === currentHotfixImpact) return 'current';
  throw new Error(`Tag ${tagName} has an unsupported or repeated ${hotfixImpactField} annotation.`);
};

export const parseReleaseTagAnnotation = (annotation: string): ReleaseImage | undefined => {
  const images = annotation.split('\n').filter((line) => line.startsWith('Image:'));
  if (images.length !== 1) return undefined;
  const match = imageAnnotation.exec(images[0]);
  if (!match) return undefined;
  const [, repository, digest] = match;
  if (!historicalImageRepository.test(repository) && !isImageRepository(repository)) return undefined;
  return { repository, digest };
};

type ReleaseTag = {
  name: string;
  annotated: boolean;
  objectSha: string;
};

export const readReleaseTags = (git: Git) => {
  const refs = git(
    'for-each-ref',
    '--format=%(refname:lstrip=2)%00%(objecttype)%00%(objectname)%00%(*objecttype)%00%(*objectname)%00%(symref)',
    'refs/tags'
  ).trimEnd();

  return refs.split('\n').flatMap((ref) => {
    const [name, objectType, objectSha, targetType, targetSha, symbolicTarget] = ref.split('\0');
    if (!releaseTagMarker.test(name)) return [];
    return [
      {
        name,
        objectSha,
        targetType,
        targetSha,
        annotated: objectType === 'tag' && targetType === 'commit' && !symbolicTarget
      }
    ];
  });
};

export const releaseTagsByCommit = (
  git: Git,
  refs: ReturnType<typeof readReleaseTags>,
  history: Pick<ReadonlySet<string>, 'has'>
) => {
  const tags = new Map<string, (typeof refs)[number][]>();
  for (const tag of refs) {
    const { objectSha, targetType, targetSha } = tag;
    const sha = targetType === 'tag' ? git('rev-parse', '--verify', `${objectSha}^{}`).trim() : targetSha || objectSha;
    if (!history.has(sha)) continue;

    const existing = tags.get(sha);
    if (existing) existing.push(tag);
    else tags.set(sha, [tag]);
  }
  return tags;
};

const releaseError = (sha: string, detail: string) => new Error(`Incomplete release evidence at ${sha}. ${detail}`);

export const verifyReleaseTag = (
  git: Git,
  sha: string,
  tag: ReleaseTag,
  { allowHistoricalImageRepository = false } = {}
) => {
  const directCommitError = () =>
    releaseError(sha, `Tag ${tag.name} must be annotated and point directly to this commit.`);
  if (!tag.annotated) throw directCommitError();

  const [headers, ...paragraphs] = git('cat-file', 'tag', tag.objectSha).split('\n\n');
  const [object, type, name] = headers.split('\n', 3);
  if (object !== `object ${sha}` || type !== 'type commit') throw directCommitError();
  if (name !== `tag ${tag.name}`) {
    throw releaseError(sha, `Tag ${tag.name} must match its annotated tag object's name.`);
  }
  const annotation = paragraphs.join('\n\n');
  const image = parseReleaseTagAnnotation(annotation);
  if (!image || (!allowHistoricalImageRepository && !isImageRepository(image.repository))) {
    throw releaseError(sha, `Tag ${tag.name} must contain one Image: registry/repository@sha256:<digest> annotation.`);
  }
  return annotation;
};

const tagMatchesApp = ({ name }: ReleaseTag, manifests: AppManifests) => {
  const match = releaseTag.exec(name);
  if (match) return manifests.has(match[1]);
  // Keep malformed version-like tags in the evidence check for their app.
  return Array.from(manifests.keys()).some(
    (app) => name.startsWith(app) && releaseTagMarker.exec(name.slice(app.length))?.index === 0
  );
};

type AppRelease = {
  path: string;
  manifest: AppManifest;
  expectedVersion: string;
};

const readReleaseVersions = (git: Git, commit: HistoryCommit, tags: readonly ReleaseTag[], manifests: AppManifests) => {
  const versions = new Map<string, AppRelease>();
  const { message, sha, subject } = commit;
  // Git normally appends a newline to the commit message.
  const [title, separator, ...body] = message.replace(/\n$/, '').split('\n');
  const counted = countedReleaseTitle.test(title);
  const entries = counted ? body : inlineReleaseEntries(subject);
  if (counted && separator !== '') {
    throw releaseError(sha, 'Separate the release title and the app versions with a blank line.');
  }
  if (counted && (entries.length === 0 || title !== formatReleaseCommitSubject(entries.length))) {
    throw releaseError(sha, 'The release title must declare the correct app count for the versions in the body.');
  }
  if (entries.length === 0) {
    throw releaseError(
      sha,
      `The release title must declare the app versions for ${tags.map(({ name }) => name).join(', ')}.`
    );
  }
  for (const entry of entries) {
    const match = releaseEntry.exec(entry);
    if (!match || versions.has(match[1])) {
      throw releaseError(
        sha,
        `Invalid or duplicate app version ${JSON.stringify(entry)} in the release ${counted ? 'body' : 'title'}.`
      );
    }
    const app = manifests.get(match[1]);
    if (!app) {
      throw releaseError(
        sha,
        `Release message names ${match[1]}, which has no deployable app manifest at this commit.`
      );
    }
    versions.set(match[1], { ...app, expectedVersion: match[2] });
  }
  const packageNames = [...versions.keys()];
  if (
    counted &&
    packageNames.some((name, index) => index > 0 && packageNames[index - 1].localeCompare(name, 'en') > 0)
  ) {
    throw releaseError(sha, 'List the app versions in package-name order in the release body.');
  }

  const missingTags = new Map(
    Array.from(versions, ([name, { expectedVersion }]) => [name, formatReleaseTag(name, expectedVersion)])
  );
  for (const tag of tags) {
    const match = releaseTag.exec(tag.name);
    if (!match || versions.get(match[1])?.expectedVersion !== match[2] || !missingTags.delete(match[1])) {
      throw releaseError(commit.sha, `Unexpected release tag ${tag.name} for title ${JSON.stringify(subject)}.`);
    }
    verifyReleaseTag(git, commit.sha, tag, { allowHistoricalImageRepository: true });
  }
  if (missingTags.size > 0) {
    throw releaseError(
      commit.sha,
      `Missing release tags ${Array.from(missingTags.values()).join(', ')}. Fetch all tags and verify publication.`
    );
  }
  return versions;
};

export const verifyReleaseChanges = (
  git: Git,
  { sha, parentSha }: Pick<HistoryCommit, 'sha' | 'parentSha'>,
  versions: Iterable<AppRelease>,
  previousVersion?: string
) => {
  if (!parentSha) throw releaseError(sha, 'A release commit requires a parent with the previous app versions.');

  const expectedManifests = new Map(Array.from(versions, (app) => [app.path, app]));
  const changelogs = new Set(Array.from(expectedManifests.keys(), appChangelogPath));
  const fields = git(
    'diff-tree',
    '--no-commit-id',
    '--raw',
    '--no-renames',
    '--ignore-submodules=none',
    '-r',
    '-z',
    parentSha,
    sha,
    '--'
  ).split('\0');
  for (let index = 0; index < fields.length - 1; index += 2) {
    const [oldMode, newMode] = fields[index].slice(1).split(' ');
    const path = fields[index + 1];
    const expected = expectedManifests.get(path);
    if (expected && oldMode === newMode && (oldMode === '100644' || oldMode === '100755')) {
      const { expectedVersion, manifest } = expected;
      const before = readManifest(git, `${parentSha}:${path}`, undefined, {
        requireStableVersion: previousVersion === undefined
      });
      if (previousVersion !== undefined && before.version !== previousVersion) {
        throw releaseError(
          sha,
          `${path} at the parent must declare version ${previousVersion}. Found ${before.version}.`
        );
      }
      try {
        checkManifestVersionChange(path, before, manifest, expectedVersion);
      } catch (error) {
        throw releaseError(sha, error instanceof Error ? error.message : String(error));
      }
      expectedManifests.delete(path);
      continue;
    }
    if (changelogs.has(path) && newMode === '100644' && (oldMode === '000000' || oldMode === newMode)) continue;
    throw releaseError(
      sha,
      `Unexpected change to ${JSON.stringify(path)}. Release commits may only update version fields and changelogs for the tagged apps.`
    );
  }
  if (expectedManifests.size > 0) {
    throw releaseError(sha, `Missing version changes in ${Array.from(expectedManifests.keys()).join(', ')}.`);
  }
};

const verifyReleaseCommit = (
  git: Git,
  commit: HistoryCommit,
  candidates: readonly ReleaseTag[],
  manifestsAt: (sha: string) => AppManifests
) => {
  const manifests = manifestsAt(commit.sha);
  let parentManifests: AppManifests | undefined;
  const tags = candidates.filter((tag) => {
    if (tagMatchesApp(tag, manifests)) return true;
    if (!commit.parentSha) return false;
    // A malformed release must still be rejected when it deletes or renames the tagged package.
    parentManifests ??= manifestsAt(commit.parentSha);
    return tagMatchesApp(tag, parentManifests);
  });
  if (tags.length === 0) return undefined;

  const versions = readReleaseVersions(git, commit, tags, manifests);
  verifyReleaseChanges(git, commit, versions.values());
  return versions;
};

export const verifyHotfixCommit = (
  git: Git,
  {
    sha,
    parentSha,
    packageName,
    version,
    previousVersion
  }: {
    sha: string;
    parentSha: string;
    packageName: string;
    version: string;
    previousVersion: string;
  },
  manifestsAt: (sha: string) => AppManifests
) => {
  if (git('cat-file', '-t', sha).trim() !== 'commit') {
    throw releaseError(sha, 'A hotfix candidate SHA must identify a commit.');
  }
  const [header, ...message] = git('cat-file', 'commit', sha).split('\n\n');
  const parents = header.split('\n').filter((line) => line.startsWith('parent '));
  if (parents.length !== 1 || parents[0] !== `parent ${parentSha}`) {
    throw releaseError(sha, `The hotfix candidate must have ${parentSha} as its only parent.`);
  }
  const expected = formatReleaseCommit([{ packageName, proposedVersion: version }]);
  if (message.join('\n\n') !== `${expected.releaseCommitMessage}\n`) {
    throw releaseError(
      sha,
      `The hotfix commit message must declare only ${packageName} at ${version} in the release body.`
    );
  }
  const app = manifestsAt(sha).get(packageName);
  if (!app) throw releaseError(sha, `The hotfix commit must contain a deployable app manifest for ${packageName}.`);
  verifyReleaseChanges(git, { sha, parentSha }, [{ ...app, expectedVersion: version }], previousVersion);
};

export const findVerifiedStableReleaseMetadata = (
  git: Git,
  history: readonly HistoryCommit[],
  tagsByCommit: ReturnType<typeof releaseTagsByCommit>,
  manifestsAt: (sha: string) => AppManifests
) => {
  const releaseShas = new Set<string>();
  for (const commit of history) {
    const tags = tagsByCommit.get(commit.sha);
    if (!tags || !hasReleaseCommitTitle(commit) || !tags.some(({ name }) => releaseTag.test(name))) continue;
    try {
      if (verifyReleaseCommit(git, commit, tags, manifestsAt)) releaseShas.add(commit.sha);
    } catch {
      // Unverified stable release claims stay visible to hotfix impact analysis.
    }
  }
  return releaseShas;
};

export const readStableReleaseBase = (
  git: Git,
  history: readonly HistoryCommit[],
  baseTag: string,
  refs = readReleaseTags(git)
) => {
  const match = releaseTag.exec(baseTag);
  if (!match) throw new Error(`Hotfix base tag ${JSON.stringify(baseTag)} must name a stable app version.`);
  const [, packageName, baseVersion] = match;
  const canonical = formatReleaseTag(packageName, baseVersion);
  const legacy = formatReleaseTag(packageName, `v${baseVersion}`);
  const baseRefs = refs.filter(({ name }) => name === canonical || name === legacy);
  if (baseRefs.length > 1) throw new Error(`Ambiguous hotfix base tags ${canonical} and ${legacy}.`);
  const base = baseRefs.find(({ name }) => name === baseTag);
  if (!base) throw new Error(`Missing hotfix base tag refs/tags/${baseTag}.`);
  if (!base.annotated) throw new Error(`Hotfix base tag ${baseTag} must be annotated and point directly to a commit.`);
  const baseSha = base.targetSha;
  const commit = history.find(({ sha }) => sha === baseSha);
  if (!commit) throw new Error(`Hotfix base tag ${baseTag} is absent from the source's first-parent history.`);

  const tags = releaseTagsByCommit(git, refs, new Set([baseSha])).get(baseSha) ?? [];
  const versions = verifyReleaseCommit(git, commit, tags, createManifestReader(git));
  if (versions?.get(packageName)?.expectedVersion !== baseVersion) {
    throw releaseError(baseSha, `Tag ${baseTag} must identify a verified release for ${packageName}.`);
  }
  return { packageName, baseTag, baseTagSha: base.objectSha, baseSha, baseVersion };
};

export const findReleases = (
  git: Git,
  history: readonly HistoryCommit[],
  manifestsAt: (sha: string) => AppManifests
) => {
  const allTags = releaseTagsByCommit(git, readReleaseTags(git), new Set(history.map(({ sha }) => sha)));
  const latest = new Map<string, { index: number; currentVersion: string }>();
  const releaseShas = new Set<string>();
  for (const [index, commit] of history.entries()) {
    const candidates = allTags.get(commit.sha);
    if (!candidates) continue;

    const versions = verifyReleaseCommit(git, commit, candidates, manifestsAt);
    if (!versions) continue;
    releaseShas.add(commit.sha);
    for (const [name, { expectedVersion }] of versions) {
      latest.set(name, { currentVersion: expectedVersion, index });
    }
  }
  return { latest, releaseShas };
};
