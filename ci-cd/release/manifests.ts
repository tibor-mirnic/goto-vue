export type Git = (...args: string[]) => string;

export type AppManifest = {
  name: string;
  version: string;
};

export type AppManifests = ReadonlyMap<string, { path: string; manifest: AppManifest }>;

export const versionPattern = '(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)';
export const packageNamePattern = '(?:@[a-z0-9._-]+/)?[a-z0-9_-][a-z0-9._-]*';
const version = new RegExp(`^${versionPattern}$`);
const packageName = new RegExp(`^${packageNamePattern}$`);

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
  if (
    !('name' in manifest) ||
    typeof manifest.name !== 'string' ||
    manifest.name.length > 214 ||
    !packageName.test(manifest.name) ||
    manifest.name.includes('..') ||
    manifest.name.includes('.lock/')
  ) {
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
  return (sha: string): AppManifests => {
    const files = new Set(
      git('ls-tree', '--full-tree', '-d', '--name-only', '-z', sha, '--', 'apps/')
        .split('\0')
        .filter((directory) => directory && !directory.endsWith('-e2e'))
        .map((directory) => `${directory}/package.json`)
    );
    const manifests = new Map<string, { path: string; manifest: AppManifest }>();
    if (files.size === 0) return manifests;

    const entries = git('--literal-pathspecs', 'ls-tree', '--full-tree', '-z', sha, '--', ...files).split('\0');
    for (const entry of entries) {
      const separator = entry.indexOf('\t');
      const path = entry.slice(separator + 1);
      if (!files.has(path)) continue;
      const [mode, , object] = entry.slice(0, separator).split(' ');
      if (mode !== '100644' && mode !== '100755') {
        throw new Error(`App manifest ${sha}:${path} must be a regular file.`);
      }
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
