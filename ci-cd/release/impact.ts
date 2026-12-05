import { PatternMatcher } from '@e2b/dockerfile-utils';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { vueTypeConsumerPaths, vueTypeTool } from './buildInputs.ts';
import { type HistoryCommit, type ReleaseHistory, gitIn } from './history.ts';
import type { Git } from './manifests.ts';
import {
  type ReleaseConfig,
  dockerfileForApp,
  isReleaseAppDirectory,
  matchesReleasePaths,
  releaseConfigPath,
  repositoryPathForApp
} from './releaseConfig.ts';
import {
  type Workspace,
  type WorkspacePackage,
  createWorkspaceReader,
  isE2ePath,
  productionPaths
} from './workspace.ts';

type Reason =
  | { kind: 'app' | 'workspace' | 'unclassified'; path: string }
  | { kind: 'dependency' | 'build-tool'; path: string; dependencyPath: readonly string[] };

export type CommitImpact = HistoryCommit & { apps: Record<string, readonly Reason[]> };

type Options = { cwd: string; history: ReleaseHistory; git?: Git };

const identifiedNonImagePath = (path: string, workspace: Workspace, historical: boolean) => {
  const appPaths = historical ? [] : workspace.apps.map((app) => workspace.packages.get(app)!.directory);
  const inApp = appPaths.some((directory) => path.startsWith(`${directory}/`));
  const inPublic =
    /^apps\/[^/]+\/public\//.test(path) || appPaths.some((directory) => path.startsWith(`${directory}/public/`));
  return (
    (!inApp && isE2ePath(path)) ||
    (!inPublic &&
      ((!inApp &&
        /^(?:ci-cd|\.changeset|\.github|\.vite-hooks|\.vscode|docs|tooling\/(?:e2e|storybook))\//.test(path)) ||
        /(?:^|\/)(?:\.storybook|__tests__)\//.test(path) ||
        /\.(?:spec|test|stories)\.[cm]?[jt]sx?$/.test(path) ||
        /^(?:README|CHANGELOG|AGENTS)(?:\.[\w-]+)?\.md$/i.test(posix.basename(path)) ||
        ['.commitlintrc.json', '.editorconfig', 'tooling/oxlintPlugin.mjs'].includes(path) ||
        /(?:^|\/)\.git(?:ignore|keep)$/.test(path)))
  );
};

const rootDockerIgnore = '.dockerignore';

const sharedWorkspacePaths = new Set([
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

const historicalVueBuildTasks = ['declarations', 'vue:typecheck'];

const historicallyUsedVueTypeTool = (workspace: Workspace, { directory, manifest }: WorkspacePackage) => {
  const build = manifest.scripts?.build ?? '';
  const tool = posix.relative(directory, vueTypeTool);
  return (
    build.includes(tool) ||
    (workspace.readFile(`${directory}/vite.config.ts`) ?? '').includes(tool) ||
    historicalVueBuildTasks.some((task) => build.includes(`run ${task}`) && manifest.scripts?.[task]?.includes(tool))
  );
};

const readDockerContext = (workspace: Workspace, dockerfile: string, sha?: string) => {
  const overridePath = `${dockerfile}.dockerignore`;
  const override = workspace.readFile(overridePath);
  const ignorePath = override === undefined ? rootDockerIgnore : overridePath;
  const rules = override ?? workspace.readFile(rootDockerIgnore) ?? '';
  try {
    const matcher = new PatternMatcher(rules.replace(/^\uFEFF/, '').split(/\r?\n/));
    return { dockerfile, ignorePath, matcher };
  } catch (error) {
    throw new Error(`Could not read Docker ignore rules from ${sha}:${ignorePath}.`, { cause: error });
  }
};

const appInputPaths = (config: ReleaseConfig, directory: string) =>
  config.impact.appInputs.filter(({ apps }) => matchesReleasePaths(directory, apps)).flatMap(({ paths }) => paths);

const effectiveAppSettings = (releaseConfig: ReleaseConfig, app: string, directory: string) => {
  if (!isReleaseAppDirectory(releaseConfig, directory)) return undefined;
  const { sharedInputs } = releaseConfig.impact;
  return {
    dockerfile: dockerfileForApp(releaseConfig, directory),
    repository: repositoryPathForApp(releaseConfig, app),
    sharedInputs: sharedInputs.filter((path) => !sharedWorkspacePaths.has(path) && path !== rootDockerIgnore),
    appInputs: [...new Set(appInputPaths(releaseConfig, directory))]
      .filter((path) => !sharedInputs.includes(path) && !sharedWorkspacePaths.has(path) && path !== rootDockerIgnore)
      .sort()
  };
};

const imageReasons = (
  workspace: Workspace,
  app: string,
  paths: readonly string[],
  historical: boolean,
  sha?: string
): Reason[] => {
  const { releaseConfig } = workspace;
  const directory = workspace.packages.get(app)!.directory;
  const dockerfile = historical ? undefined : dockerfileForApp(releaseConfig, directory);
  const inputs = historical ? [] : appInputPaths(releaseConfig, directory);
  const { sharedInputs } = releaseConfig.impact;
  const appDirectories = historical ? [] : workspace.apps.map((name) => workspace.packages.get(name)!.directory);
  const assignedInputs = appDirectories.flatMap((appDirectory) => appInputPaths(releaseConfig, appDirectory));
  const controls = new Set(
    appDirectories.flatMap((appDirectory) => {
      const file = dockerfileForApp(releaseConfig, appDirectory);
      return file === 'Dockerfile' ? [`${file}.dockerignore`] : [file, `${file}.dockerignore`];
    })
  );
  const dependencies = productionPaths(workspace, app);
  const reasons: Reason[] = [];
  let docker: ReturnType<typeof readDockerContext> | undefined;
  for (const path of paths) {
    if (path === releaseConfigPath) continue;
    const shared = !historical && matchesReleasePaths(path, sharedInputs);
    const explicitApp = matchesReleasePaths(path, inputs);
    const isControl =
      dockerfile !== undefined && [dockerfile, `${dockerfile}.dockerignore`, rootDockerIgnore].includes(path);
    const excluded = identifiedNonImagePath(path, workspace, historical);
    if (excluded && !isControl && !shared && !explicitApp) continue;
    if (dockerfile !== undefined) docker ??= readDockerContext(workspace, dockerfile, sha);
    if (docker) {
      // Docker loads these build controls separately from the filtered context.
      if (path === docker.ignorePath || path === docker.dockerfile) {
        reasons.push({ kind: path === rootDockerIgnore ? 'workspace' : 'app', path });
        continue;
      }
      if (path === rootDockerIgnore || (!shared && !explicitApp && controls.has(path)) || docker.matcher.matches(path))
        continue;
    }
    if (shared || sharedWorkspacePaths.has(path) || path === rootDockerIgnore) {
      reasons.push({ kind: 'workspace', path });
      continue;
    }
    if (explicitApp) reasons.push({ kind: 'app', path });
    if (excluded) continue;
    if (path === vueTypeTool) {
      const consumers = historical
        ? Array.from(dependencies).flatMap(([directory, dependencyPath]) => {
            const owner = workspace.directories.get(directory);
            return owner && historicallyUsedVueTypeTool(workspace, owner) ? [dependencyPath] : [];
          })
        : vueTypeConsumerPaths(workspace, app, dependencies).values();
      for (const dependencyPath of consumers) {
        reasons.push({ kind: 'build-tool', path, dependencyPath });
      }
      continue;
    }
    const directory = fileOwner(workspace, path);
    if (directory === undefined) {
      if (!matchesReleasePaths(path, assignedInputs)) {
        reasons.push({ kind: 'unclassified', path });
      }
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

const mapImpact = ({ cwd, history, git = gitIn(cwd) }: Options, historical: boolean): CommitImpact[] => {
  const apps = Object.keys(history.apps).sort();
  // Each app history is a suffix of the same ordered list of non-release commits.
  const commits = Object.values(history.apps).reduce<readonly HistoryCommit[]>(
    (longest, app) => (app.commits.length > longest.length ? app.commits : longest),
    []
  );
  const readWorkspace = createWorkspaceReader(git);
  let previousAfter: { sha: string; workspace: Workspace } | undefined;
  return commits.map((commit) => {
    const changed = changedPaths(git, commit);
    if (changed.before.length + changed.after.length === 0) return { ...commit, apps: {} };
    const before =
      previousAfter && previousAfter.sha === commit.parentSha
        ? previousAfter.workspace
        : readWorkspace(commit.parentSha);
    const after = readWorkspace(commit.sha);
    previousAfter = { sha: commit.sha, workspace: after };
    const settingsChanged = !historical && before.releaseConfig !== after.releaseConfig;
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
      if (settingsChanged) {
        const directory = (after.packages.get(app) ?? before.packages.get(app))?.directory;
        if (
          directory &&
          !isDeepStrictEqual(
            effectiveAppSettings(before.releaseConfig, app, directory),
            effectiveAppSettings(after.releaseConfig, app, directory)
          )
        ) {
          const reason: Reason = { kind: 'app', path: releaseConfigPath };
          reasons.set(JSON.stringify(reason), reason);
        }
      }
      for (const [workspace, paths, sha] of [
        [before, changed.before, commit.parentSha],
        [after, changed.after, commit.sha]
      ] as const) {
        if (paths.length === 0 || !workspace.apps.includes(app)) continue;
        for (const reason of imageReasons(workspace, app, paths, historical, sha)) {
          reasons.set(JSON.stringify(reason), reason);
        }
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

export const mapReleaseImpact = (options: Options) => mapImpact(options, false);

// Verify tags from the publisher that predated Docker context filtering and Vue task reachability.
export const mapHistoricalHotfixImpact = (options: Options) => mapImpact(options, true);
