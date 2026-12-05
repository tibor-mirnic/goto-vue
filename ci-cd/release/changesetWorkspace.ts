import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { getPackages } from '@manypkg/get-packages';

import type { Git } from './manifests.ts';
import { parseWorkspacePatterns } from './workspace.ts';

const workspacePath = 'pnpm-workspace.yaml';
type Packages = Awaited<ReturnType<typeof getPackages>>;
const isRegular = (mode: string) => mode === '100644' || mode === '100755';

const readTreeFile = (git: Git, sha: string, path: string, entry: string) => {
  const [mode, , object] = entry.split(' ');
  if (!isRegular(mode)) throw new Error(`${sha}:${path} must be a regular file.`);
  return git('cat-file', 'blob', object);
};

export const readRegularSourceFile = (git: Git, sha: string, path: string) => {
  const entry = git('--literal-pathspecs', 'ls-tree', '--full-tree', '-z', sha, '--', path).split('\t', 1)[0];
  return entry ? readTreeFile(git, sha, path, entry) : undefined;
};

export const getReleasePackages = async (cwd: string): Promise<Packages> => {
  for (const path of ['package.json', workspacePath]) {
    if (!lstatSync(join(cwd, path), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`The selected workspace must contain a regular ${path}.`);
    }
  }
  // Constrain workspace expansion before the loader reads package manifests.
  const patterns = parseWorkspacePatterns(readFileSync(join(cwd, workspacePath), 'utf8'), workspacePath);
  for (const pattern of patterns) {
    const glob = pattern.replace(/^!+/, '');
    if (isAbsolute(glob) || glob.includes('\\') || posix.normalize(glob).startsWith('..')) {
      throw new Error(`${workspacePath} must use patterns within the workspace. Found ${JSON.stringify(pattern)}.`);
    }
  }
  const packages = await getPackages(cwd);
  if (packages.rootDir !== cwd || packages.tool.type !== 'pnpm') {
    throw new Error('Changesets must use the selected pnpm workspace as its root.');
  }
  const names = new Set<string>();
  for (const { dir, packageJson } of packages.packages) {
    const path = relative(cwd, dir);
    if (
      isAbsolute(path) ||
      path === '..' ||
      path.startsWith(`..${sep}`) ||
      realpathSync(dir) !== dir ||
      !lstatSync(join(dir, 'package.json')).isFile()
    ) {
      throw new Error(
        `Changesets package ${packageJson.name} must have a regular manifest within the selected workspace.`
      );
    }
    if (names.has(packageJson.name)) throw new Error(`Duplicate Changesets package name ${packageJson.name}.`);
    names.add(packageJson.name);
  }
  return packages;
};

export const withHistoricalChangesetWorkspace = async <Result>(
  git: Git,
  sha: string,
  inspect: (packages: Packages) => Result
): Promise<Result> => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'goto-release-workspace-')));
  try {
    const nonregular = new Map<string, string>();
    // Stage only workspace metadata. Using the same loader preserves its package glob and exclusion semantics.
    for (const entry of git('ls-tree', '--full-tree', '-rz', sha).split('\0')) {
      const tab = entry.indexOf('\t');
      const path = entry.slice(tab + 1);
      if (path !== workspacePath && path !== 'package.json' && !path.endsWith('/package.json')) continue;
      if (
        path.split('/').some((segment) => !segment || segment === '.' || segment === '..' || segment.includes('\\'))
      ) {
        throw new Error(`Invalid workspace metadata path ${JSON.stringify(path)} at ${sha}.`);
      }
      const file = join(directory, path);
      mkdirSync(dirname(file), { recursive: true });
      const header = entry.slice(0, tab);
      if (path.endsWith('/package.json') && !isRegular(header.split(' ', 1)[0])) {
        // Let the native glob decide whether the path matters without following a symlink.
        nonregular.set(dirname(file), path);
        writeFileSync(file, JSON.stringify({ name: path }), { flag: 'wx' });
      } else {
        writeFileSync(file, readTreeFile(git, sha, path, header), { flag: 'wx' });
      }
    }
    const packages = await getReleasePackages(directory);
    for (const { dir } of packages.packages) {
      const path = nonregular.get(dir);
      if (path) throw new Error(`${sha}:${path} must be a regular file.`);
    }
    return inspect(packages);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};
