import { posix } from 'node:path';

import { isRegularGitFile, readGitTree } from './gitTree.ts';
import { createReleaseConfigReader, isReleaseAppDirectory } from './releaseConfig.ts';
import { isReleasePackageName, versionPattern } from './releaseValidation.ts';

export { packageNamePattern, versionPattern } from './releaseValidation.ts';

export type Git = (...args: string[]) => string;

export type AppManifest = {
  name: string;
  version: string;
};

export type AppManifests = ReadonlyMap<string, { path: string; manifest: AppManifest }>;

const version = new RegExp(`^${versionPattern}$`);

type ManifestReadOptions = { requireStableVersion?: boolean };

export const parseManifest = (
  content: string,
  location: string,
  { requireStableVersion = true }: ManifestReadOptions = {}
): AppManifest => {
  let manifest: unknown;
  try {
    manifest = JSON.parse(content);
  } catch (error) {
    throw new Error(`Invalid JSON in app manifest ${location}.`, { cause: error });
  }
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !('version' in manifest) ||
    typeof manifest.version !== 'string' ||
    !manifest.version ||
    (requireStableVersion && !version.test(manifest.version))
  ) {
    const expected = requireStableVersion ? 'an X.Y.Z version' : 'a version';
    throw new Error(`Expected an app manifest with ${expected} at ${location}.`);
  }
  if (!('name' in manifest) || typeof manifest.name !== 'string' || !isReleasePackageName(manifest.name)) {
    throw new Error(`App manifest ${location} must declare a package name usable in a Git release tag.`);
  }
  return manifest as AppManifest;
};

export const readManifest = (git: Git, location: string, object = location, options?: ManifestReadOptions) =>
  parseManifest(git('cat-file', 'blob', object), location, options);

export const checkManifestVersionChange = (
  path: string,
  { version: beforeVersion, ...before }: AppManifest,
  { version: afterVersion, ...after }: AppManifest,
  expectedVersion: string
) => {
  if (afterVersion !== expectedVersion) {
    throw new Error(`${path} must declare version ${expectedVersion}. Found ${afterVersion}.`);
  }
  // Package export conditions are evaluated in manifest key order.
  if (beforeVersion === afterVersion || JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error(`${path} must change only its version field.`);
  }
};

export const appChangelogPath = (manifestPath: string) => manifestPath.replace(/package\.json$/, 'CHANGELOG.md');

export const createManifestReader = (git: Git, options?: ManifestReadOptions) => {
  const manifestsByObject = new Map<string, AppManifest>();
  const readConfig = createReleaseConfigReader(git);
  return (sha: string): AppManifests => {
    const files = readGitTree(git, sha);
    const config = readConfig(sha, files);
    const manifests = new Map<string, { path: string; manifest: AppManifest }>();
    for (const [path, file] of files) {
      if (posix.basename(path) !== 'package.json' || !isReleaseAppDirectory(config, posix.dirname(path))) continue;
      if (!isRegularGitFile(file)) {
        throw new Error(`App manifest ${sha}:${path} must be a regular file.`);
      }
      const { object } = file;
      const manifest = manifestsByObject.get(object) ?? readManifest(git, `${sha}:${path}`, object, options);
      manifestsByObject.set(object, manifest);
      const previous = manifests.get(manifest.name);
      if (previous) {
        throw new Error(`Duplicate package name ${manifest.name} at SHA ${sha} in ${previous.path} and ${path}.`);
      }
      manifests.set(manifest.name, { path, manifest });
    }
    return manifests;
  };
};
