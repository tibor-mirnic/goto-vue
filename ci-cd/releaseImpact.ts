import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { usesVueTypeTool, vueTypeTool } from './releaseBuildInputs.ts';
import { type HistoryCommit, type ReleaseHistory, gitIn } from './releaseHistory.ts';
import type { Git } from './releaseManifests.ts';
import { type Workspace, createWorkspaceReader, isE2ePath, productionPaths } from './releaseWorkspace.ts';

type Reason =
  | { kind: 'app' | 'workspace' | 'unclassified'; path: string }
  | { kind: 'dependency' | 'build-tool'; path: string; dependencyPath: readonly string[] };

export type CommitImpact = HistoryCommit & { apps: Record<string, readonly Reason[]> };

type Options = { cwd: string; history: ReleaseHistory };

const identifiedNonImagePath = (path: string) =>
  isE2ePath(path) ||
  (!/^apps\/[^/]+\/public\//.test(path) &&
    (/^(?:ci-cd|\.changeset|\.github|\.vite-hooks|\.vscode|docs|tooling\/(?:e2e|storybook))\//.test(path) ||
      /(?:^|\/)(?:\.storybook|__tests__)\//.test(path) ||
      /\.(?:spec|test|stories)\.[cm]?[jt]sx?$/.test(path) ||
      /^(?:README|CHANGELOG|AGENTS)(?:\.[\w-]+)?\.md$/i.test(posix.basename(path)) ||
      ['.commitlintrc.json', '.editorconfig', 'tooling/oxlintPlugin.mjs'].includes(path) ||
      /(?:^|\/)\.git(?:ignore|keep)$/.test(path)));

const sharedWorkspacePaths = new Set([
  '.dockerignore',
  '.npmrc',
  '.node-version',
  '.nvmrc',
  'Dockerfile',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'vite.config.ts'
]);

const rootBuildManifest = (content: string | undefined) => {
  if (content === undefined) return undefined;
  const { scripts, ...manifest } = JSON.parse(content);
  const buildScripts = Object.fromEntries(Object.entries(scripts ?? {}).filter(([name]) => !name.startsWith('ci-cd:')));
  if (Object.keys(buildScripts).length > 0) manifest.scripts = buildScripts;
  return manifest;
};

const changedPaths = (git: Git, { sha, parentSha }: HistoryCommit) => {
  // Reporting a move as a deletion and an addition preserves both owners.
  const revisions = parentSha ? [parentSha, sha] : ['--root', sha];
  const fields = git(
    'diff-tree',
    '-r',
    '--no-commit-id',
    '--name-status',
    '--no-renames',
    '--no-relative',
    '--ignore-submodules=none',
    '-z',
    ...revisions,
    '--'
  ).split('\0');
  const before: string[] = [];
  const after: string[] = [];
  for (let index = 0; index < fields.length - 1; index += 2) {
    const [status, path] = [fields[index], fields[index + 1]];
    if (identifiedNonImagePath(path)) continue;
    if (status !== 'A') before.push(path);
    if (status !== 'D') after.push(path);
  }
  return { before, after };
};

const fileOwner = (workspace: Workspace, path: string) => {
  for (let directory = posix.dirname(path); directory !== '.'; directory = posix.dirname(directory)) {
    if (workspace.directories.has(directory)) return directory;
  }
};

const imageReasons = (workspace: Workspace, app: string, paths: readonly string[]): Reason[] => {
  const dependencies = productionPaths(workspace, app);
  const reasons: Reason[] = [];
  for (const path of paths) {
    if (sharedWorkspacePaths.has(path)) {
      reasons.push({ kind: 'workspace', path });
      continue;
    }
    if (path === vueTypeTool) {
      for (const [directory, dependencyPath] of dependencies) {
        const owner = workspace.directories.get(directory);
        if (owner && usesVueTypeTool(workspace, owner)) reasons.push({ kind: 'build-tool', path, dependencyPath });
      }
      continue;
    }
    const directory = fileOwner(workspace, path);
    if (directory === undefined) {
      reasons.push({ kind: 'unclassified', path });
      continue;
    }
    const relative = posix.relative(directory, path);
    if (
      relative.startsWith('tests/') ||
      (relative.startsWith('src/stories/') && workspace.readFile(`${directory}/.storybook/main.ts`) !== undefined)
    )
      continue;
    const dependencyPath = dependencies.get(directory);
    if (dependencyPath?.length === 1) reasons.push({ kind: 'app', path });
    else if (dependencyPath) reasons.push({ kind: 'dependency', path, dependencyPath });
  }
  return reasons;
};

export const mapReleaseImpact = ({ cwd, history }: Options): CommitImpact[] => {
  const apps = Object.keys(history.apps).sort();
  // Each app history is a suffix of the same ordered list of non-release commits.
  const commits = Object.values(history.apps).reduce<readonly HistoryCommit[]>(
    (longest, app) => (app.commits.length > longest.length ? app.commits : longest),
    []
  );
  const git = gitIn(cwd);
  const readWorkspace = createWorkspaceReader(git);
  return commits.map((commit) => {
    const changed = changedPaths(git, commit);
    if (changed.before.length + changed.after.length === 0) return { ...commit, apps: {} };
    const before = readWorkspace(commit.parentSha);
    const after = readWorkspace(commit.sha);
    if (
      changed.before.includes('package.json') &&
      changed.after.includes('package.json') &&
      isDeepStrictEqual(
        rootBuildManifest(before.readFile('package.json')),
        rootBuildManifest(after.readFile('package.json'))
      )
    ) {
      changed.before = changed.before.filter((path) => path !== 'package.json');
      changed.after = changed.after.filter((path) => path !== 'package.json');
    }
    const entries = apps.flatMap((app) => {
      const reasons = new Map<string, Reason>();
      for (const [workspace, paths] of [
        [before, changed.before],
        [after, changed.after]
      ] as const) {
        if (!workspace.apps.includes(app)) continue;
        for (const reason of imageReasons(workspace, app, paths)) reasons.set(JSON.stringify(reason), reason);
      }
      if (reasons.size === 0) return [];
      return [
        [
          app,
          Array.from(reasons.keys())
            .sort()
            .map((key) => reasons.get(key)!)
        ] as const
      ];
    });
    return { ...commit, apps: Object.fromEntries(entries) };
  });
};
