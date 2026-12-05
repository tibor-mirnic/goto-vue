import { readFileSync } from 'node:fs';

import { hotfixTargetVersion, parseHotfixVersion } from '../release/hotfixVersions.ts';
import { imageRepositoryPathForPackage, isImageDigest, isImageRepository } from '../release/imageReference.ts';
import type { publishReleaseWithAliases } from '../release/publication.ts';
import {
  defaultStableBranchRef,
  formatReleaseTag,
  isReleasePackageName,
  isRepositoryRelativePath,
  requireSha,
  versionPattern
} from '../release/releaseValidation.ts';

type Publication = Awaited<ReturnType<typeof publishReleaseWithAliases>>;
type PublishedImage = Extract<Publication, { status: 'completed' }>['images'][number];
type Hotfix = NonNullable<Publication['hotfix']>;

const stableVersion = new RegExp(`^${versionPattern}$`);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isPackageName = (value: unknown): value is string => typeof value === 'string' && isReleasePackageName(value);

const isBranchRef = (ref: unknown): ref is string =>
  typeof ref === 'string' &&
  ref.startsWith('refs/heads/') &&
  !ref.includes('..') &&
  !ref.includes('@{') &&
  !ref.endsWith('.') &&
  !Array.from(ref).some(
    (character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127 || '~^:?*[\\'.includes(character)
  ) &&
  ref.split('/').every((component) => component && !component.startsWith('.') && !component.endsWith('.lock'));

const readSha = (name: string, value: unknown) => {
  if (typeof value !== 'string') throw new Error(`Provide a full commit SHA for ${name}.`);
  requireSha(name, value);
  return value;
};

const readHotfix = (input: unknown, sourceSha: string, stableRef: string): Hotfix => {
  if (!isRecord(input)) throw new Error('Expected a published hotfix record.');
  const { packageName, baseTag, baseVersion, branchRef, targetVersion, status, version, gitTag, candidateSha } = input;
  if (
    !isPackageName(packageName) ||
    typeof baseVersion !== 'string' ||
    (baseTag !== formatReleaseTag(packageName, baseVersion) &&
      baseTag !== formatReleaseTag(packageName, `v${baseVersion}`)) ||
    !isBranchRef(branchRef) ||
    branchRef === stableRef ||
    input.sourceSha !== sourceSha ||
    targetVersion !== hotfixTargetVersion(baseVersion)
  ) {
    throw new Error('The published hotfix record must identify its app, stable base, maintenance branch and source.');
  }
  const line = {
    packageName,
    baseTag,
    baseTagSha: readSha('hotfix base tag', input.baseTagSha),
    baseSha: readSha('hotfix base', input.baseSha),
    baseVersion,
    branchRef,
    sourceSha,
    targetVersion
  };
  if (status === 'no-release' && version === null && gitTag === null && candidateSha === null) {
    return { ...line, status, version, gitTag, candidateSha };
  }
  if (
    status === 'release' &&
    typeof version === 'string' &&
    parseHotfixVersion(version)?.targetVersion === targetVersion &&
    gitTag === formatReleaseTag(packageName, version)
  ) {
    return { ...line, status, version, gitTag, candidateSha: readSha('hotfix candidate', candidateSha) };
  }
  throw new Error('The published hotfix record must match its release status, version and Git tag.');
};

const readImage = (
  input: unknown,
  candidateSha: string,
  protectedNamespace: string | undefined
): PublishedImage & { imageReference: string; registryNamespace: string } => {
  if (!isRecord(input)) throw new Error('Expected a published image entry.');
  const { packageName, directory, repository, repositoryPath, digest, gitTag, versionAlias, candidateTag, version } =
    input;
  if (!isPackageName(packageName) || typeof directory !== 'string' || !isRepositoryRelativePath(directory)) {
    throw new Error('Every published image must identify its app and directory.');
  }
  if (repositoryPath !== undefined && protectedNamespace === undefined) {
    throw new Error(`A custom repository path for ${packageName} requires a protected registry namespace.`);
  }
  if (repositoryPath !== undefined && typeof repositoryPath !== 'string') {
    throw new Error(`Expected a valid image repository path for ${packageName}.`);
  }
  const suffix = `/${repositoryPath ?? imageRepositoryPathForPackage(packageName)}`;
  if (typeof repository !== 'string' || !isImageRepository(repository) || !repository.endsWith(suffix)) {
    throw new Error(`Expected the image repository for ${packageName}.`);
  }
  const registryNamespace = repository.slice(0, -suffix.length);
  if (protectedNamespace !== undefined && registryNamespace !== protectedNamespace) {
    throw new Error(`Expected the image repository for ${packageName} in the protected registry namespace.`);
  }
  if (!isImageRepository(registryNamespace)) {
    throw new Error(`Expected a registry namespace in the image repository for ${packageName}.`);
  }
  if (!isImageDigest(digest)) throw new Error(`Expected a sha256 image digest for ${packageName}.`);
  if (
    typeof version !== 'string' ||
    version.length > 128 ||
    (!stableVersion.test(version) && !parseHotfixVersion(version))
  ) {
    throw new Error(`Expected a valid published version for ${packageName}.`);
  }
  if (gitTag !== formatReleaseTag(packageName, version))
    throw new Error(`Expected the exact Git tag for ${packageName}.`);
  if (candidateTag !== `candidate-${candidateSha}`)
    throw new Error(`Expected the candidate image tag for ${packageName}.`);
  if (versionAlias !== `${repository}:${version}`)
    throw new Error(`Expected the published version alias for ${packageName}.`);
  return {
    packageName,
    directory,
    version,
    repository,
    ...(repositoryPath !== undefined && { repositoryPath }),
    candidateTag,
    digest,
    gitTag,
    versionAlias,
    registryNamespace,
    imageReference: `${repository}@${digest}`
  };
};

// The runner protects this artifact and writes it only after successful publication.
export const readPublishedRelease = (path: string) => {
  const json = readFileSync(path, 'utf8');
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch (error) {
    throw new Error('Invalid published release JSON.', { cause: error });
  }
  if (!isRecord(input) || (input.status !== 'completed' && input.status !== 'no-release')) {
    throw new Error('Expected a completed publication or a no-release result.');
  }

  const { status } = input;
  const sourceSha = readSha('publication source', input.sourceSha);
  const { stableRef, registryNamespace: protectedNamespace } = input;
  if (stableRef !== undefined && !isBranchRef(stableRef)) {
    throw new Error('The publication must identify a valid stable branch ref.');
  }
  if (
    protectedNamespace !== undefined &&
    (typeof protectedNamespace !== 'string' || !isImageRepository(protectedNamespace))
  ) {
    throw new Error('The publication must identify a valid registry namespace.');
  }
  const hotfix =
    'hotfix' in input ? readHotfix(input.hotfix, sourceSha, stableRef ?? defaultStableBranchRef) : undefined;
  const selection = { ...(stableRef !== undefined && { stableRef }), ...(hotfix && { hotfix }) };
  if (status === 'no-release') {
    if (
      'images' in input ||
      'apps' in input ||
      'candidateSha' in input ||
      protectedNamespace !== undefined ||
      (hotfix && hotfix.status !== status)
    ) {
      throw new Error('A no-release publication must have no candidate or published images.');
    }
    return { status: 'no-release' as const, sourceSha, ...selection };
  }

  const candidateSha = readSha('publication candidate', input.candidateSha);
  if (candidateSha === sourceSha) throw new Error('The publication candidate must differ from its source.');
  if (!Array.isArray(input.images) || input.images.length === 0)
    throw new Error('Expected at least one published image.');
  const apps = new Set<string>();
  const directories = new Set<string>();
  const repositories = new Set<string>();
  let registryNamespace: string | undefined;
  const images = input.images.map((entry: unknown) => {
    const { registryNamespace: namespace, ...image } = readImage(entry, candidateSha, protectedNamespace);
    if (apps.has(image.packageName)) throw new Error(`Duplicate app ${image.packageName} in the publication.`);
    if (directories.has(image.directory)) {
      throw new Error(`Duplicate deployment directory ${JSON.stringify(image.directory)} in the publication.`);
    }
    if (repositories.has(image.repository))
      throw new Error(`Duplicate image repository ${image.repository} in the publication.`);
    apps.add(image.packageName);
    directories.add(image.directory);
    repositories.add(image.repository);
    registryNamespace ??= namespace;
    if (registryNamespace !== namespace) throw new Error('Published images must share one registry namespace.');
    return image;
  });
  if (hotfix) {
    const [app] = images;
    if (
      hotfix.status !== 'release' ||
      hotfix.candidateSha !== candidateSha ||
      images.length !== 1 ||
      app.packageName !== hotfix.packageName ||
      app.version !== hotfix.version ||
      app.gitTag !== hotfix.gitTag
    ) {
      throw new Error('The published hotfix record must match the candidate and its single released app.');
    }
  } else if (images.some(({ version }) => !stableVersion.test(version))) {
    throw new Error('A published hotfix version requires its hotfix record.');
  }
  return {
    status: 'completed' as const,
    sourceSha,
    candidateSha,
    ...selection,
    ...(protectedNamespace !== undefined && { registryNamespace: protectedNamespace }),
    images
  };
};
