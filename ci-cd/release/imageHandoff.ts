import { realpathSync } from 'node:fs';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { checkCandidateWorktree } from './candidateTree.ts';
import { formatReleaseCommit, formatReleaseTag } from './evidence.ts';
import { gitIn, requireSha } from './history.ts';
import { type TrustedHotfixContext, inspectTrustedHotfix } from './hotfixContext.ts';
import {
  type HotfixSelectionOptions,
  type HotfixTagEvidence,
  type HotfixVersionPlan,
  inspectHotfixPlan
} from './hotfixPlan.ts';
import {
  imageRepositoryPathForPackage,
  isImageRegistryHost,
  isImageRepository,
  isImageRepositoryComponent
} from './imageReference.ts';
import { type Git, checkManifestVersionChange, createManifestReader } from './manifests.ts';

type Options = {
  cwd: string;
  sourceSha: string;
  registryNamespace?: string;
  hotfix?:
    | TrustedHotfixContext
    | { expected: HotfixVersionPlan; activeBranches: HotfixSelectionOptions['activeBranches'] };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readRegistryNamespace = (namespace: string | undefined) => {
  const [host, ...parts] = namespace?.split('/') ?? [];
  const path = parts.join('/');
  if (
    !namespace ||
    /\s/.test(namespace) ||
    !isImageRegistryHost(host) ||
    !parts.length ||
    !parts.every(isImageRepositoryComponent)
  ) {
    throw new Error('Provide an image registry namespace with an explicit host and repository prefix.');
  }
  return { host, path };
};

const readVersionedApps = (git: Git, sourceSha: string, candidateSha: string, requireStableVersion: boolean) => {
  const readManifests = createManifestReader(git, { requireStableVersion });
  const source = readManifests(sourceSha);
  const candidate = readManifests(candidateSha);
  if (source.size !== candidate.size) throw new Error('The candidate must preserve the source app manifests.');

  const apps = [];
  for (const [packageName, { path, manifest }] of candidate) {
    const before = source.get(packageName);
    if (before?.path !== path)
      throw new Error(`The candidate changed the source directory or package name for ${path}.`);
    const { version } = manifest;
    if (before.manifest.version === version) continue;
    checkManifestVersionChange(path, before.manifest, manifest, version);
    apps.push({ packageName, directory: posix.dirname(path), version });
  }
  return apps.sort((left, right) => left.packageName.localeCompare(right.packageName, 'en'));
};

const readImageApps = (
  inputs: unknown[],
  expected: ReturnType<typeof readVersionedApps>,
  { host, path }: ReturnType<typeof readRegistryNamespace>,
  candidateSha: string
) => {
  const expectedByName = new Map(expected.map((app) => [app.packageName, app]));
  const destinations = new Set<string>();
  const candidateTag = `candidate-${candidateSha}`;
  const apps = inputs.map((input: unknown) => {
    if (!isRecord(input) || typeof input.packageName !== 'string') {
      throw new Error('Every handoff app entry must have a package name.');
    }
    const app = expectedByName.get(input.packageName);
    if (!app) throw new Error(`The handoff app ${input.packageName} has no versioned candidate manifest.`);
    const { packageName, directory, version } = app;
    if (input.directory !== directory) throw new Error(`Expected app directory ${directory} for ${packageName}.`);
    if (input.version !== version) throw new Error(`Expected candidate version ${version} for ${packageName}.`);

    const repository = `${host}/${path}/${imageRepositoryPathForPackage(packageName)}`;
    if (!isImageRepository(repository)) {
      throw new Error(`Package ${packageName} cannot be represented as image repository ${repository}.`);
    }
    if (destinations.has(repository)) throw new Error(`Duplicate image destination ${repository}:${candidateTag}.`);
    destinations.add(repository);
    return { ...app, repository, candidateTag };
  });
  if (
    apps.length === 0 ||
    !isDeepStrictEqual(
      apps.map(({ packageName }) => packageName),
      [...expectedByName.keys()]
    )
  ) {
    throw new Error('The handoff app list must match the versioned candidate manifests in package-name order.');
  }
  return apps;
};

const verifyHotfixSelection = (
  input: Record<string, unknown>,
  { hotfix, cwd, sourceSha }: Options,
  git: Git
): { hotfix?: HotfixVersionPlan; priorHotfixTags?: readonly HotfixTagEvidence[] } => {
  if (!hotfix) {
    if ('hotfix' in input) throw new Error('Provide the independent hotfix selection for this preparation result.');
    return {};
  }

  const checkExpected = (expected: HotfixVersionPlan) => {
    if (
      !isDeepStrictEqual(input.hotfix, expected) ||
      input.status !== expected.status ||
      sourceSha !== expected.sourceSha ||
      (expected.status === 'release' &&
        (typeof expected.candidateSha !== 'string' || input.candidateSha !== expected.candidateSha))
    ) {
      throw new Error('The preparation result must match the independently trusted hotfix selection and candidate.');
    }
  };

  if ('selection' in hotfix) {
    const { plan, priorHotfixTags } = inspectTrustedHotfix(cwd, hotfix, git);
    checkExpected(plan);
    return { hotfix: plan, ...(priorHotfixTags?.length && { priorHotfixTags }) };
  }

  const { expected, activeBranches } = hotfix;
  checkExpected(expected);

  const { baseTag, branchRef } = expected;
  const { plan: verified, priorHotfixTags } = inspectHotfixPlan({
    cwd,
    git,
    selection: { baseTag, branchRef, sourceSha },
    activeBranches,
    savedAttempt:
      expected.status === 'release' && expected.candidateSha !== null
        ? { ...expected, candidateSha: expected.candidateSha }
        : undefined
  });
  if (!isDeepStrictEqual(verified, expected)) {
    throw new Error('The hotfix selection must match the verified release line and version.');
  }
  return { hotfix: verified, ...(priorHotfixTags?.length && { priorHotfixTags }) };
};

export const readImageHandoff = (json: string, options: Options) => {
  const { cwd, sourceSha, registryNamespace } = options;
  let input: unknown;
  try {
    input = JSON.parse(json);
  } catch (error) {
    throw new Error('Invalid release preparation JSON.', { cause: error });
  }
  if (!isRecord(input) || (input.status !== 'release' && input.status !== 'no-release') || !Array.isArray(input.apps)) {
    throw new Error('Expected a release preparation result.');
  }
  requireSha('selected source', sourceSha);
  if (sourceSha !== input.sourceSha)
    throw new Error(`The handoff source SHA must match the selected source ${sourceSha}.`);

  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const git = gitIn(cwd, env);
  const selection = verifyHotfixSelection(input, options, git);
  if (input.status === 'no-release') {
    if (
      input.releaseCommitSubject !== null ||
      input.releaseCommitMessage !== null ||
      'candidateSha' in input ||
      'preparationDir' in input ||
      !isDeepStrictEqual(input.gitTags, []) ||
      (selection.hotfix !== undefined && input.apps.length !== 0) ||
      input.apps.some((app: unknown) => !isRecord(app) || app.proposedVersion !== null)
    ) {
      throw new Error('A no-release preparation result must have no proposed versions or release metadata.');
    }
    return { status: 'no-release' as const, sourceSha, ...selection };
  }

  const { candidateSha, preparationDir } = input;
  if (typeof candidateSha !== 'string') throw new Error('Provide a full commit SHA for the candidate.');
  requireSha('candidate', candidateSha);

  const root = git('rev-parse', '--show-toplevel').replace(/\n$/, '');
  if (preparationDir !== realpathSync(cwd) || preparationDir !== realpathSync(root)) {
    throw new Error('The preparation directory must match the selected checkout root.');
  }
  const head = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
  if (head !== candidateSha) throw new Error(`Checkout HEAD ${head} does not match the candidate SHA ${candidateSha}.`);
  const commit = git('cat-file', 'commit', candidateSha);
  const separator = commit.indexOf('\n\n');
  const parents = commit
    .slice(0, separator)
    .split('\n')
    .filter((line) => line.startsWith('parent '));
  if (!isDeepStrictEqual(parents, [`parent ${sourceSha}`]) || git('cat-file', '-t', sourceSha).trim() !== 'commit') {
    throw new Error(`The candidate must have the selected source ${sourceSha} as its sole parent.`);
  }
  const dirty = git(
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.filemode=true',
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
    '--ignore-submodules=none'
  ).trimEnd();
  if (dirty) throw new Error(`The candidate checkout must be clean.\n${dirty}`);
  // Status can omit changes to paths with assume-unchanged or skip-worktree set.
  const hasHiddenPaths = git('ls-files', '-v', '-z', '--')
    .split('\0')
    .some((entry) => /^[a-zS] /.test(entry));
  if (hasHiddenPaths) checkCandidateWorktree(preparationDir, env, candidateSha, new Map());

  const expectedApps = readVersionedApps(git, sourceSha, candidateSha, selection.hotfix === undefined);
  const apps = readImageApps(input.apps, expectedApps, readRegistryNamespace(registryNamespace), candidateSha);
  const { releaseCommitSubject, releaseCommitMessage } = formatReleaseCommit(
    apps.map(({ packageName, version }) => ({ packageName, proposedVersion: version }))
  );
  if (input.releaseCommitSubject !== releaseCommitSubject || input.releaseCommitMessage !== releaseCommitMessage) {
    throw new Error('The handoff release message must match the ordered candidate apps and versions.');
  }
  if (separator < 0 || commit.slice(separator + 2) !== `${releaseCommitMessage}\n`) {
    throw new Error('The candidate commit message must match the complete planned release message.');
  }
  const gitTags = apps.map(({ packageName, version }) => formatReleaseTag(packageName, version));
  if (!isDeepStrictEqual(input.gitTags, gitTags)) {
    throw new Error('The handoff ordered Git tags must match the candidate apps and versions.');
  }
  return {
    status: 'release' as const,
    preparationDir,
    sourceSha,
    candidateSha,
    releaseCommitSubject,
    releaseCommitMessage,
    gitTags,
    ...selection,
    apps
  };
};
