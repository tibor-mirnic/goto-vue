import { posix } from 'node:path';
import { JSON_SCHEMA, load } from 'js-yaml';

import { type GitFile, isRegularGitFile, readGitTree } from './gitTree.ts';
import { imageRepositoryPathForPackage, isImageRepositoryComponent } from './imageReference.ts';
import type { Git } from './manifests.ts';
import { hasSafePathComponents, isReleasePackageName, isRepositoryRelativePath } from './releaseValidation.ts';

export { isRepositoryRelativePath } from './releaseValidation.ts';

export const releaseConfigPath = 'ci-cd/release.yaml';
const appDirectoryToken = '{appDir}';
const globComponent = /^[\p{L}\p{M}\p{N}._@+*?[\]! -]+$/u;

type ImpactInputs = { apps: readonly string[]; paths: readonly string[] };

export type ReleaseConfig = {
  schemaVersion: 1;
  apps: { include: readonly string[]; exclude: readonly string[] };
  images: { dockerfile: string; repositories: Readonly<Record<string, string>> };
  git: { identity: { name: string; email: string } };
  impact: { sharedInputs: readonly string[]; appInputs: readonly ImpactInputs[] };
};

const defaults: ReleaseConfig = {
  schemaVersion: 1,
  apps: { include: ['apps/*'], exclude: ['apps/*-e2e'] },
  images: { dockerfile: `${appDirectoryToken}/Dockerfile`, repositories: {} },
  git: { identity: { name: 'Goto Release', email: 'release@goto-vue.invalid' } },
  impact: { sharedInputs: [], appInputs: [] }
};

const isRepositoryGlob = (glob: string) =>
  !glob.startsWith('!') &&
  hasSafePathComponents(glob) &&
  glob
    .split('/')
    .every((component) => globComponent.test(component) && !/[[\]]/.test(component.replace(/\[!?[^[\]]+\]/g, '')));

export const matchesReleasePaths = (path: string, globs: readonly string[]) =>
  globs.some((glob) => {
    if (glob === 'apps/*') return /^apps\/[^/]+$/.test(path);
    if (glob === 'apps/*-e2e') return /^apps\/[^/]*-e2e$/.test(path);
    return posix.matchesGlob(path, glob);
  });

export const isReleaseAppDirectory = (config: ReleaseConfig, directory: string) => {
  if (
    directory === '.' ||
    !matchesReleasePaths(directory, config.apps.include) ||
    matchesReleasePaths(directory, config.apps.exclude)
  )
    return false;
  if (!isRepositoryRelativePath(directory))
    throw new Error(`Unsafe release app directory ${JSON.stringify(directory)}.`);
  return true;
};

export const dockerfileForApp = (config: ReleaseConfig, directory: string) => {
  if (!isRepositoryRelativePath(directory)) throw new Error(`Invalid app directory ${JSON.stringify(directory)}.`);
  return config.images.dockerfile.replace(appDirectoryToken, () => directory);
};

export const repositoryPathForApp = (config: ReleaseConfig, packageName: string) =>
  Object.hasOwn(config.images.repositories, packageName)
    ? config.images.repositories[packageName]
    : imageRepositoryPathForPackage(packageName);

const mapping = (value: unknown, field: string, keys?: readonly string[]): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${field} must be a mapping.`);
  const record = value as Record<string, unknown>;
  if (keys) {
    const invalid = Object.keys(record).find((key) => !keys.includes(key));
    if (invalid !== undefined) throw new Error(`Unexpected setting ${field}.${invalid}.`);
  }
  return record;
};

const optionalMapping = (value: unknown, field: string, keys?: readonly string[]) =>
  value === undefined ? {} : mapping(value, field, keys);

const strings = (value: unknown, field: string, isValid: (value: string) => boolean, expected: string) => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && isValid(item))) {
    throw new Error(`${field} must be an array of ${expected}.`);
  }
  return [...new Set<string>(value)].sort();
};

const globs = (value: unknown, field: string, fallback?: readonly string[]) =>
  value === undefined && fallback !== undefined
    ? fallback
    : strings(value, field, isRepositoryGlob, 'repository-relative paths or globs');

const imageRepositories = (value: unknown) => {
  const repositories = optionalMapping(value, 'images.repositories');
  return Object.fromEntries(
    Object.entries(repositories).map(([name, path]) => {
      if (!isReleasePackageName(name))
        throw new Error(`Invalid package name for images.repositories: ${JSON.stringify(name)}.`);
      if (typeof path !== 'string' || path.length > 255 || !path.split('/').every(isImageRepositoryComponent)) {
        throw new Error(`images.repositories.${name} must be a registry-relative image repository path.`);
      }
      return [name, path];
    })
  );
};

const dockerfileTemplate = (value: unknown) => {
  const expanded = typeof value === 'string' ? value.replace(appDirectoryToken, 'appDir') : '';
  if (
    typeof value !== 'string' ||
    !isRepositoryRelativePath(expanded) ||
    /[{}]/.test(expanded) ||
    (value.includes(appDirectoryToken) && !value.split('/').includes(appDirectoryToken))
  ) {
    throw new Error(
      `images.dockerfile must be a repository-relative path with an optional ${appDirectoryToken} segment.`
    );
  }
  return value;
};

const identityName = /^[^.,:;<>'"\\\s][^<>]*$/u;
const trailingIdentityPunctuation = /[.,:;<>'"\\]$/u;
const identityEmail =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/;

const gitIdentity = (value: unknown) => {
  if (value === undefined) return defaults.git.identity;
  const { name, email } = mapping(value, 'git.identity', ['name', 'email']);
  if (
    typeof name !== 'string' ||
    name !== name.trim() ||
    /\p{Cc}/u.test(name) ||
    !identityName.test(name) ||
    trailingIdentityPunctuation.test(name)
  ) {
    throw new Error(
      'git.identity.name must be a Git author name without surrounding whitespace or control characters.'
    );
  }
  if (typeof email !== 'string' || !identityEmail.test(email) || email !== email.trim()) {
    throw new Error('git.identity.email must be a Git author email address.');
  }
  return { name, email };
};

const impactInputs = (value: unknown) => {
  if (value === undefined) return defaults.impact.appInputs;
  if (!Array.isArray(value)) throw new Error('impact.appInputs must be an array of app input mappings.');
  return value.map((input, index) => {
    const field = `impact.appInputs[${index}]`;
    const { apps, paths } = mapping(input, field, ['apps', 'paths']);
    return {
      apps: globs(apps, `${field}.apps`),
      paths: globs(paths, `${field}.paths`)
    };
  });
};

const parseReleaseConfig = (content: string, location: string): ReleaseConfig => {
  try {
    const config = mapping(load(content, { schema: JSON_SCHEMA }), 'release', [
      'schemaVersion',
      'apps',
      'images',
      'git',
      'impact'
    ]);
    if (config.schemaVersion !== 1) throw new Error('schemaVersion must be 1.');
    const apps = optionalMapping(config.apps, 'apps', ['include', 'exclude']);
    const images = optionalMapping(config.images, 'images', ['dockerfile', 'repositories']);
    const git = optionalMapping(config.git, 'git', ['identity']);
    const impact = optionalMapping(config.impact, 'impact', ['sharedInputs', 'appInputs']);
    return {
      schemaVersion: 1,
      apps: {
        include: globs(apps.include, 'apps.include', defaults.apps.include),
        exclude: globs(apps.exclude, 'apps.exclude', defaults.apps.exclude)
      },
      images: {
        dockerfile: dockerfileTemplate(
          images.dockerfile === undefined ? defaults.images.dockerfile : images.dockerfile
        ),
        repositories: imageRepositories(images.repositories)
      },
      git: { identity: gitIdentity(git.identity) },
      impact: {
        sharedInputs: globs(impact.sharedInputs, 'impact.sharedInputs', defaults.impact.sharedInputs),
        appInputs: impactInputs(impact.appInputs)
      }
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid release configuration at ${location}: ${detail}`, { cause: error });
  }
};

export const createReleaseConfigReader = (git: Git) => {
  const configurations = new Map<string, ReleaseConfig>();
  return (sha: string | undefined, files: ReadonlyMap<string, GitFile>) => {
    const file = files.get(releaseConfigPath);
    const location = `${sha}:${releaseConfigPath}`;
    if (file === undefined) return defaults;
    if (!isRegularGitFile(file)) throw new Error(`Expected a regular file at ${location}.`);
    const config =
      configurations.get(file.object) ?? parseReleaseConfig(git('cat-file', 'blob', file.object), location);
    configurations.set(file.object, config);
    return config;
  };
};

export const readReleaseConfig = (git: Git, sha: string) =>
  createReleaseConfigReader(git)(sha, readGitTree(git, sha, releaseConfigPath));
