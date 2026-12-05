import { posix } from 'node:path';
import { load } from 'js-yaml';

import type { Git } from './manifests.ts';

const productionFields = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;
export const taskDependencyFields = ['dependencies', 'devDependencies', 'peerDependencies'] as const;
type DependencyField = (typeof productionFields)[number] | (typeof taskDependencyFields)[number];
const appDirectory = /^apps\/[^/]+$/;
const e2eDirectory = /^apps\/[^/]+-e2e(?:\/|$)/;

type Manifest = {
  name: string;
  scripts?: Record<string, string>;
} & Partial<Record<DependencyField, Record<string, string>>>;

export type WorkspacePackage = { directory: string; manifest: Manifest };

type GitFile = { mode: string; object: string };

export type Workspace = {
  packages: ReadonlyMap<string, WorkspacePackage>;
  directories: ReadonlyMap<string, WorkspacePackage>;
  apps: readonly string[];
  readFile: (path: string) => string | undefined;
};

export const isE2ePath = (path: string) => e2eDirectory.test(path);

export const parseWorkspacePatterns = (yaml: string, location: string): readonly string[] => {
  try {
    const config = load(yaml);
    if (config === undefined || config === null) return [];
    if (typeof config !== 'object' || Array.isArray(config)) throw new Error('Expected a pnpm workspace mapping.');
    if (!('packages' in config)) return [];
    const patterns = config.packages;
    if (!Array.isArray(patterns) || !patterns.every((pattern) => typeof pattern === 'string' && pattern.length > 0)) {
      throw new Error('The pnpm packages setting must be an array of path patterns.');
    }
    return patterns;
  } catch (error) {
    throw new Error(`Could not read pnpm workspace patterns from ${location}.`, { cause: error });
  }
};

const matchesWorkspace = (directory: string, patterns: readonly string[]) => {
  const matches = (pattern: string) => posix.matchesGlob(directory, pattern.replace(/^\.\//, '').replace(/\/$/, ''));
  return (
    patterns.some((pattern) => !pattern.startsWith('!') && matches(pattern)) &&
    !patterns.some((pattern) => pattern.startsWith('!') && matches(pattern.slice(1)))
  );
};

const readTree = (git: Git, sha: string) => {
  const files = new Map<string, GitFile>();
  for (const entry of git('ls-tree', '--full-tree', '-rz', sha).split('\0')) {
    if (!entry) continue;
    const separator = entry.indexOf('\t');
    const [mode, , object] = entry.slice(0, separator).split(' ');
    files.set(entry.slice(separator + 1), { mode, object });
  }
  return files;
};

const parseManifest = (content: string, location: string): Manifest => {
  try {
    const manifest = JSON.parse(content) as Manifest;
    if (typeof manifest?.name !== 'string' || !manifest.name) throw new Error('Expected a package name.');
    for (const field of [...productionFields, 'devDependencies', 'scripts'] as const) {
      const value = manifest[field];
      if (value === undefined) continue;
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.values(value).some((entry) => typeof entry !== 'string')
      ) {
        throw new Error(`Expected ${field} to map names to strings.`);
      }
    }
    return manifest;
  } catch (error) {
    throw new Error(`Invalid workspace manifest at ${location}.`, { cause: error });
  }
};

export const createWorkspaceReader = (git: Git) => {
  const yamlCache = new Map<string, readonly string[]>();
  const manifestCache = new Map<string, Manifest>();
  const blobCache = new Map<string, string>();
  const readBlob = (file: GitFile, location: string) => {
    if (file.mode !== '100644' && file.mode !== '100755') throw new Error(`Expected a regular file at ${location}.`);
    const content = blobCache.get(file.object) ?? git('cat-file', 'blob', file.object);
    blobCache.set(file.object, content);
    return content;
  };
  return (sha?: string): Workspace => {
    const files = sha === undefined ? new Map<string, GitFile>() : readTree(git, sha);
    const readFile = (path: string) => {
      const file = files.get(path);
      return file === undefined ? undefined : readBlob(file, `${sha}:${path}`);
    };
    const workspaceFile = files.get('pnpm-workspace.yaml');
    let patterns: readonly string[] = [];
    if (workspaceFile) {
      const location = `${sha}:pnpm-workspace.yaml`;
      patterns =
        yamlCache.get(workspaceFile.object) ?? parseWorkspacePatterns(readBlob(workspaceFile, location), location);
      yamlCache.set(workspaceFile.object, patterns);
    }
    const packages = new Map<string, WorkspacePackage>();
    const directories = new Map<string, WorkspacePackage>();
    const apps: string[] = [];
    for (const [path, file] of files) {
      if (!path.endsWith('/package.json')) continue;
      const directory = posix.dirname(path);
      const isApp = appDirectory.test(directory) && !isE2ePath(directory);
      if (isE2ePath(directory) || (!isApp && !matchesWorkspace(directory, patterns))) continue;
      const location = `${sha}:${path}`;
      const manifest = manifestCache.get(file.object) ?? parseManifest(readBlob(file, location), location);
      manifestCache.set(file.object, manifest);
      const previous = packages.get(manifest.name);
      if (previous) {
        throw new Error(
          `Duplicate workspace package ${manifest.name} at ${location} and ${previous.directory}/package.json.`
        );
      }
      const workspacePackage = { directory, manifest };
      packages.set(manifest.name, workspacePackage);
      directories.set(directory, workspacePackage);
      if (isApp) apps.push(manifest.name);
    }
    return { packages, directories, apps: apps.sort(), readFile };
  };
};

export const workspaceDependency = (workspace: Workspace, owner: WorkspacePackage, name: string, specifier: string) => {
  const [protocol, ...suffix] = specifier.split(':');
  const target = suffix.join(':');
  if (['workspace', 'link', 'file'].includes(protocol) && /^\.\.?(?:\/|$)/.test(target)) {
    return workspace.directories.get(posix.join(owner.directory, target).replace(/\/$/, ''));
  }
  if (protocol === 'workspace') {
    // A workspace alias is workspace:package@range, including scoped package names.
    const alias = target.lastIndexOf('@');
    return workspace.packages.get(alias > 0 ? target.slice(0, alias) : name);
  }
  // pnpm can link a same-name workspace package through a catalog or a version range.
  if (protocol === 'catalog' || suffix.length === 0) return workspace.packages.get(name);
  return undefined;
};

const dependencyPaths = (workspace: Workspace, app: string, fields: readonly DependencyField[]) => {
  const paths = new Map<string, readonly string[]>();
  const queue = [[app]];
  for (const path of queue) {
    const owner = workspace.packages.get(path[path.length - 1]);
    if (owner === undefined || paths.has(owner.directory)) continue;
    paths.set(owner.directory, path);
    const dependencies = fields
      .flatMap((field) => Object.entries(owner.manifest[field] ?? {}))
      .map(([name, specifier]) => workspaceDependency(workspace, owner, name, specifier)?.manifest.name)
      .filter((name): name is string => name !== undefined)
      .sort();
    for (const name of dependencies) queue.push([...path, name]);
  }
  return paths;
};

export const productionPaths = (workspace: Workspace, app: string) => dependencyPaths(workspace, app, productionFields);

// Vite+ selects transitive workspace packages from these fields for vp run --filter <package>^....
export const taskDependencyPaths = (workspace: Workspace, app: string) =>
  dependencyPaths(workspace, app, taskDependencyFields);
