import type { HistoryCommit } from './history.ts';
import {
  type AppManifest,
  type AppManifests,
  type Git,
  packageNamePattern,
  readManifest,
  versionPattern
} from './manifests.ts';

const releaseEntry = new RegExp(`^(${packageNamePattern}):v(${versionPattern})$`);
const releaseTag = new RegExp(`^(.+)-v${versionPattern}$`);
const releaseTitle = 'chore: release ';
const countedReleaseTitle = new RegExp(`^${releaseTitle}[0-9]+ apps?$`);

const formatReleaseCommitSubject = (count: number) => `${releaseTitle}${count} ${count === 1 ? 'app' : 'apps'}`;

export const formatReleaseCommit = (apps: readonly { packageName: string; proposedVersion: string }[]) => {
  const releaseCommitSubject = formatReleaseCommitSubject(apps.length);
  const body = apps.map(({ packageName, proposedVersion }) => `${packageName}:v${proposedVersion}`).join('\n');
  return { releaseCommitSubject, releaseCommitMessage: `${releaseCommitSubject}\n\n${body}` };
};

export const formatReleaseTag = (packageName: string, version: string) => `${packageName}-v${version}`;

const inlineReleaseEntries = (subject: string) =>
  subject.startsWith(releaseTitle) ? subject.slice(releaseTitle.length).split(', ') : [];

export const hasReleaseCommitTitle = ({ message, subject }: HistoryCommit) => {
  if (countedReleaseTitle.test(message.split('\n', 1)[0])) return true;
  const entries = inlineReleaseEntries(subject);
  return entries.length > 0 && entries.every((entry) => releaseEntry.test(entry));
};

const imageAnnotation =
  /^Image: [a-zA-Z0-9][a-zA-Z0-9.-]*(?::[0-9]+)?(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/;

type ReleaseTag = {
  name: string;
  annotated: boolean;
  objectSha: string;
};

const releaseTagsByCommit = (git: Git, history: ReadonlySet<string>) => {
  const refs = git(
    'for-each-ref',
    '--format=%(refname:lstrip=2)%00%(objecttype)%00%(objectname)%00%(*objecttype)%00%(*objectname)',
    'refs/tags'
  ).trimEnd();

  const tags = new Map<string, ReleaseTag[]>();
  if (!refs) return tags;
  for (const ref of refs.split('\n')) {
    const [name, objectType, objectSha, targetType, targetSha] = ref.split('\0');
    if (!name.includes('-v')) continue;
    const sha = targetType === 'tag' ? git('rev-parse', '--verify', `${objectSha}^{}`).trim() : targetSha || objectSha;
    if (!history.has(sha)) continue;

    const tag = { name, annotated: objectType === 'tag' && targetType === 'commit', objectSha };
    const existing = tags.get(sha);
    if (existing) existing.push(tag);
    else tags.set(sha, [tag]);
  }
  return tags;
};

const releaseError = (sha: string, detail: string) => new Error(`Incomplete release evidence at ${sha}. ${detail}`);

const tagMatchesApp = ({ name }: ReleaseTag, manifests: AppManifests) => {
  const match = releaseTag.exec(name);
  return match ? manifests.has(match[1]) : Array.from(manifests.keys()).some((app) => name.startsWith(`${app}-v`));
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

  const expectedTags = new Set(
    Array.from(versions, ([name, { expectedVersion }]) => formatReleaseTag(name, expectedVersion))
  );
  for (const tag of tags) {
    if (!expectedTags.delete(tag.name)) {
      throw releaseError(commit.sha, `Unexpected release tag ${tag.name} for title ${JSON.stringify(subject)}.`);
    }
    if (!tag.annotated) {
      throw releaseError(commit.sha, `Tag ${tag.name} must be annotated and point directly to this commit.`);
    }
    const tagObject = git('cat-file', 'tag', tag.objectSha);
    const [headers, ...paragraphs] = tagObject.split('\n\n');
    if (!headers.split('\n').includes(`tag ${tag.name}`)) {
      throw releaseError(commit.sha, `Tag ${tag.name} must match its annotated tag object's name.`);
    }
    const images = paragraphs
      .join('\n\n')
      .split('\n')
      .filter((line) => line.startsWith('Image:'));
    if (images.length !== 1 || !imageAnnotation.test(images[0])) {
      throw releaseError(
        commit.sha,
        `Tag ${tag.name} must contain one Image: registry/repository@sha256:<digest> annotation.`
      );
    }
  }
  if (expectedTags.size > 0) {
    throw releaseError(
      commit.sha,
      `Missing release tags ${Array.from(expectedTags).join(', ')}. Fetch all tags and verify publication.`
    );
  }
  return versions;
};

const verifyReleaseChanges = (
  git: Git,
  { sha, parentSha }: HistoryCommit,
  versions: ReadonlyMap<string, AppRelease>
) => {
  if (!parentSha) throw releaseError(sha, 'A release commit requires a parent with the previous app versions.');

  const expectedManifests = new Map(Array.from(versions.values(), (app) => [app.path, app]));
  const changelogs = new Set(
    Array.from(expectedManifests.keys(), (path) => path.replace(/package\.json$/, 'CHANGELOG.md'))
  );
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
      const { version: beforeVersion, ...before } = readManifest(git, `${parentSha}:${path}`);
      const { version: afterVersion, ...after } = manifest;
      if (afterVersion !== expectedVersion) {
        throw releaseError(sha, `${path} must declare version ${expectedVersion}. Found ${afterVersion}.`);
      }
      // Package export conditions are evaluated in manifest key order.
      if (beforeVersion === afterVersion || JSON.stringify(before) !== JSON.stringify(after)) {
        throw releaseError(sha, `${path} must change only its version field.`);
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

export const findReleases = (
  git: Git,
  history: readonly HistoryCommit[],
  manifestsAt: (sha: string) => AppManifests
) => {
  const allTags = releaseTagsByCommit(git, new Set(history.map(({ sha }) => sha)));
  const latest = new Map<string, { index: number; currentVersion: string }>();
  const releaseShas = new Set<string>();
  for (const [index, commit] of history.entries()) {
    const candidates = allTags.get(commit.sha);
    if (!candidates) continue;

    const manifests = manifestsAt(commit.sha);
    let parentManifests: AppManifests | undefined;
    const tags = candidates.filter((tag) => {
      if (tagMatchesApp(tag, manifests)) return true;
      if (!commit.parentSha) return false;
      // A malformed release must still be rejected when it deletes or renames the tagged package.
      parentManifests ??= manifestsAt(commit.parentSha);
      return tagMatchesApp(tag, parentManifests);
    });
    if (tags.length === 0) continue;

    const versions = readReleaseVersions(git, commit, tags, manifests);
    verifyReleaseChanges(git, commit, versions);
    releaseShas.add(commit.sha);
    for (const [name, { expectedVersion }] of versions) {
      latest.set(name, { currentVersion: expectedVersion, index });
    }
  }
  return { latest, releaseShas };
};
