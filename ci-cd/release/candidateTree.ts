import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { checkCandidateChangelog, checkChangelogFile } from './candidateChangelogs.ts';
import { gitIn } from './history.ts';
import {
  type Git,
  appChangelogPath,
  checkManifestVersionChange,
  createManifestReader,
  parseManifest
} from './manifests.ts';
import type { AppVersionPlan } from './versions.ts';

export type CandidateFiles = ReadonlyMap<string, { mode: string; blob: string }>;

export const readCandidateApps = (
  cwd: string,
  git: Git,
  sourceSha: string,
  apps: readonly AppVersionPlan[],
  manifestOptions?: Parameters<typeof parseManifest>[2]
) => {
  const source = createManifestReader(git, manifestOptions)(sourceSha);
  return apps.map((app) => {
    const entry = source.get(app.packageName);
    if (!entry) throw new Error(`No release app manifest for ${app.packageName} at ${sourceSha}.`);
    const { path, manifest } = entry;
    const manifestFile = join(cwd, path);
    if (
      !lstatSync(join(cwd, 'apps')).isDirectory() ||
      !lstatSync(dirname(manifestFile)).isDirectory() ||
      !lstatSync(manifestFile).isFile() ||
      readFileSync(manifestFile, 'utf8') !== git('cat-file', 'blob', `${sourceSha}:${path}`)
    ) {
      throw new Error(`${path} must match its source manifest before versioning.`);
    }

    const changelogPath = appChangelogPath(path);
    const mode = git('--literal-pathspecs', 'ls-tree', sourceSha, '--', changelogPath).split(' ', 1)[0];
    if (mode && mode !== '100644')
      throw new Error(`${changelogPath} must be a non-executable regular file at the source.`);
    checkChangelogFile(cwd, changelogPath, Boolean(mode));
    const previous = mode ? git('cat-file', 'blob', `${sourceSha}:${changelogPath}`) : undefined;
    if (mode && readFileSync(join(cwd, changelogPath), 'utf8') !== previous) {
      throw new Error(`${changelogPath} must match its source content before versioning.`);
    }
    return { app, path, manifest, changelogPath, previous };
  });
};

const readWorktreeChanges = (cwd: string, env: NodeJS.ProcessEnv, baseline: string) => {
  const directory = mkdtempSync(join(tmpdir(), 'goto-candidate-tree-'));
  try {
    // A fresh index checks the full working tree without refreshing the caller's index or
    // inheriting assume-unchanged or skip-worktree flags.
    const gitWithIndex = gitIn(cwd, { ...env, GIT_INDEX_FILE: join(directory, 'index') });
    const git = (...args: string[]) =>
      gitWithIndex(
        '-c',
        'core.splitIndex=false',
        '-c',
        'core.sparseCheckout=false',
        '-c',
        'index.sparse=false',
        '-c',
        'core.ignoreStat=false',
        '-c',
        'core.fsmonitor=false',
        ...args
      );
    git('read-tree', baseline);
    const fields = git(
      '-c',
      'core.filemode=true',
      'diff',
      '--raw',
      '--no-renames',
      '--no-ext-diff',
      '--no-relative',
      '--ignore-submodules=none',
      '-z',
      baseline,
      '--'
    ).split('\0');
    const tracked: { path: string; oldMode: string; newMode: string }[] = [];
    for (let index = 0; index < fields.length - 1; index += 2) {
      const [oldMode, newMode] = fields[index].slice(1).split(' ');
      tracked.push({ path: fields[index + 1], oldMode, newMode });
    }
    const untracked = git('ls-files', '--others', '--exclude-standard', '-z', '--').split('\0').filter(Boolean);
    return { tracked, untracked };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const checkCandidateFiles = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  sourceSha: string,
  apps: ReturnType<typeof readCandidateApps>
) => {
  const { tracked, untracked } = readWorktreeChanges(cwd, env, sourceSha);
  const git = gitIn(cwd, env);
  const manifests = new Set(apps.map(({ path }) => path));
  const changelogs = new Set(apps.map(({ changelogPath }) => changelogPath));
  const unexpected = (path: string) => new Error(`Unexpected candidate tree change to ${JSON.stringify(path)}.`);
  const files = new Map<string, { mode: string; blob: string }>();
  const recordFile = (path: string, mode: string) => {
    const blob = git('hash-object', '--no-filters', '--', path).trim();
    files.set(path, { mode, blob });
  };
  for (const { path, oldMode, newMode } of tracked) {
    const manifest = (oldMode === '100644' || oldMode === '100755') && manifests.delete(path);
    const changelog = oldMode === '100644' && changelogs.delete(path);
    if (oldMode !== newMode || (!manifest && !changelog)) throw unexpected(path);
    recordFile(path, newMode);
  }
  for (const path of untracked) {
    if (!changelogs.delete(path)) throw unexpected(path);
    recordFile(path, '100644');
  }
  if (manifests.size || changelogs.size) {
    throw new Error(`Missing candidate tree changes to ${[...manifests, ...changelogs].join(', ')}.`);
  }
  return files;
};

export const checkCandidateWorktree = (cwd: string, env: NodeJS.ProcessEnv, tree: string, files: CandidateFiles) => {
  const { tracked, untracked } = readWorktreeChanges(cwd, env, tree);
  const changed = new Set([...tracked.map(({ path }) => path), ...untracked]);
  const git = gitIn(cwd, env);
  for (const [path, { blob }] of files) {
    if (!changed.has(path) && git('hash-object', '--no-filters', '--', path).trim() !== blob) changed.add(path);
  }
  if (changed.size) {
    throw new Error(`The candidate checkout changed after verification.\n${JSON.stringify([...changed])}`);
  }
};

export const checkCandidateTree = async (
  cwd: string,
  env: NodeJS.ProcessEnv,
  sourceSha: string,
  apps: ReturnType<typeof readCandidateApps>,
  generatedPaths: readonly string[],
  manifestOptions?: Parameters<typeof parseManifest>[2]
) => {
  for (const path of generatedPaths) {
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(`Changesets did not consume ${path}.`);
  }
  const git = gitIn(cwd, env);
  const staged = git(
    'diff',
    '--cached',
    '--name-only',
    '--no-relative',
    '--ignore-submodules=none',
    '-z',
    sourceSha,
    '--'
  );
  if (staged)
    throw new Error(`The candidate must leave the index unchanged. Staged changes: ${JSON.stringify(staged)}.`);
  const files = checkCandidateFiles(cwd, env, sourceSha, apps);
  for (const { app, path, manifest, changelogPath, previous } of apps) {
    checkManifestVersionChange(
      path,
      manifest,
      parseManifest(readFileSync(join(cwd, path), 'utf8'), path, manifestOptions),
      app.proposedVersion
    );
    checkChangelogFile(cwd, changelogPath, true);
    await checkCandidateChangelog(cwd, env, git, sourceSha, changelogPath, previous, app);
  }
  return files;
};
