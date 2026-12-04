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

export const readCandidateApps = (cwd: string, git: Git, sourceSha: string, apps: readonly AppVersionPlan[]) => {
  const source = createManifestReader(git)(sourceSha);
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

const checkCandidateFiles = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  sourceSha: string,
  apps: ReturnType<typeof readCandidateApps>
) => {
  const directory = mkdtempSync(join(tmpdir(), 'goto-candidate-tree-'));
  try {
    // A source index checks the full working tree without refreshing the caller's index or
    // inheriting assume-unchanged or skip-worktree flags.
    const sourceGit = gitIn(cwd, { ...env, GIT_INDEX_FILE: join(directory, 'index') });
    sourceGit('read-tree', sourceSha);
    const tracked = sourceGit(
      '-c',
      'core.filemode=true',
      'diff',
      '--raw',
      '--no-renames',
      '--no-ext-diff',
      '--no-relative',
      '--ignore-submodules=none',
      '-z',
      sourceSha,
      '--'
    ).split('\0');
    const untracked = new Set(
      sourceGit('ls-files', '--others', '--exclude-standard', '-z', '--').split('\0').filter(Boolean)
    );
    const manifests = new Set(apps.map(({ path }) => path));
    const changelogs = new Set(apps.map(({ changelogPath }) => changelogPath));
    const unexpected = (path: string) => new Error(`Unexpected candidate tree change to ${JSON.stringify(path)}.`);
    for (let i = 0; i < tracked.length - 1; i += 2) {
      const [oldMode, newMode] = tracked[i].slice(1).split(' ');
      const path = tracked[i + 1];
      if (oldMode === newMode && (oldMode === '100644' || oldMode === '100755') && manifests.delete(path)) continue;
      if (oldMode === '100644' && oldMode === newMode && changelogs.delete(path)) continue;
      throw unexpected(path);
    }
    for (const path of untracked) {
      if (!changelogs.delete(path)) throw unexpected(path);
    }
    if (manifests.size || changelogs.size) {
      throw new Error(`Missing candidate tree changes to ${[...manifests, ...changelogs].join(', ')}.`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

export const checkCandidateTree = async (
  cwd: string,
  env: NodeJS.ProcessEnv,
  sourceSha: string,
  apps: ReturnType<typeof readCandidateApps>,
  generatedPaths: readonly string[]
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
  checkCandidateFiles(cwd, env, sourceSha, apps);
  for (const { app, path, manifest, changelogPath, previous } of apps) {
    checkManifestVersionChange(
      path,
      manifest,
      parseManifest(readFileSync(join(cwd, path), 'utf8'), path),
      app.proposedVersion
    );
    checkChangelogFile(cwd, changelogPath, true);
    await checkCandidateChangelog(cwd, env, git, sourceSha, changelogPath, previous, app);
  }
};
