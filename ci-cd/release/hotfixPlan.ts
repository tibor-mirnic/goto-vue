import {
  formatReleaseTag,
  hasHotfixReleaseClaim,
  readReleaseTags,
  readStableReleaseBase,
  verifyHotfixCommit,
  verifyReleaseTag
} from './evidence.ts';
import { type HistoryCommit, firstParentHistory, gitIn, requireFullHistory, requireSha } from './history.ts';
import { calculateHotfixVersion, hotfixTargetVersion, parseHotfixVersion } from './hotfixVersions.ts';
import { mapReleaseImpact } from './impact.ts';
import { type Git, createManifestReader, packageNamePattern, versionPattern } from './manifests.ts';
import type { AppVersionPlan } from './versions.ts';

type HotfixSelection = { baseTag: string; branchRef: string; sourceSha: string };
type HotfixBranchBinding = { packageName: string; targetVersion: string; branchRef: string };
type HotfixLine = ReturnType<typeof readStableReleaseBase> &
  HotfixSelection &
  Pick<HotfixBranchBinding, 'targetVersion'>;
type SavedHotfixAttempt = HotfixLine & { version: string; candidateSha: string };
export type HotfixTagEvidence = { name: string; objectSha: string };

export type HotfixSelectionOptions = {
  selection: HotfixSelection;
  // The trusted runner supplies the branch bindings independently of the request.
  activeBranches: readonly HotfixBranchBinding[];
};

type HotfixPlanOptions = HotfixSelectionOptions & {
  cwd: string;
  git?: Git;
} & (
    | { savedAttempt?: SavedHotfixAttempt; expectedCandidateSha?: undefined }
    | { savedAttempt?: undefined; expectedCandidateSha: string }
  );

export type HotfixVersionPlan = HotfixLine &
  (
    | { status: 'release'; version: string; gitTag: string; candidateSha: string | null }
    | { status: 'no-release'; version: null; gitTag: null; candidateSha: null }
  );

export const readHotfixBranchTip = (git: Git, branchRef: string) => {
  git('check-ref-format', branchRef);
  const branch = git('for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', branchRef)
    .split('\n')
    .find((line) => line.startsWith(`${branchRef}\0`));
  if (!branch) throw new Error(`Missing hotfix branch ${branchRef}.`);

  const [, tip, symbolicTarget] = branch.split('\0');
  if (symbolicTarget) throw new Error(`Hotfix branch ${branchRef} must be a direct branch ref.`);
  return tip;
};

const versionedTag = new RegExp(`^(${packageNamePattern})-v?${versionPattern}(?:-hotfix\\.[0-9]+)?$`);

const readHotfixContributions = (
  cwd: string,
  git: Git,
  packageName: string,
  baseline: { sha: string; version: string },
  commits: readonly HistoryCommit[]
) => {
  if (commits.length === 0) return [];
  const impact = mapReleaseImpact({
    cwd,
    git,
    history: {
      sourceSha: commits[commits.length - 1].sha,
      apps: {
        [packageName]: { packageName, baselineSha: baseline.sha, currentVersion: baseline.version, commits }
      }
    }
  });
  return impact.flatMap(({ sha, subject, apps }) =>
    Object.hasOwn(apps, packageName) ? [{ sha, subject, reasons: apps[packageName] }] : []
  );
};

const readPublishedHotfixes = (
  cwd: string,
  git: Git,
  history: readonly HistoryCommit[],
  refs: ReturnType<typeof readReleaseTags>,
  { baseSha, baseVersion, packageName, targetVersion }: HotfixLine,
  manifestsAt: ReturnType<typeof createManifestReader>
) => {
  const baseIndex = history.findIndex(({ sha }) => sha === baseSha);
  const indices = new Map(history.map(({ sha }, index) => [sha, index]));
  const stems = [
    formatReleaseTag(packageName, `${targetVersion}-hotfix`),
    formatReleaseTag(packageName, `v${targetVersion}-hotfix`)
  ];
  const releases = refs.flatMap((tag) => {
    if (!stems.some((stem) => tag.name === stem || tag.name.startsWith(`${stem}.`))) return [];
    const taggedApp = versionedTag.exec(tag.name)?.[1];
    if (taggedApp !== undefined && taggedApp !== packageName) return [];
    const version = tag.name.slice(packageName.length + 1);
    const parsed = parseHotfixVersion(version);
    if (!parsed || parsed.targetVersion !== targetVersion) {
      throw new Error(`Invalid hotfix tag ${tag.name} for ${packageName} ${targetVersion}.`);
    }
    if (!tag.annotated) verifyReleaseTag(git, tag.targetSha || tag.objectSha, tag);
    const index = indices.get(tag.targetSha);
    if (index === undefined || index <= baseIndex) {
      throw new Error(`Hotfix tag ${tag.name} must be on the selected first-parent history after base ${baseSha}.`);
    }
    return [{ tag, index, version }];
  });

  let previous = { index: baseIndex, sha: baseSha, version: baseVersion };
  const published = new Map<string, { candidateSha: string; sourceSha: string; tag: HotfixTagEvidence }>();
  for (const { tag, index, version } of releases.sort((left, right) => left.index - right.index)) {
    const expected = calculateHotfixVersion(baseVersion, previous.index === baseIndex ? undefined : previous.version);
    const { sha, parentSha } = history[index];
    if (version !== expected || index <= previous.index + 1 || !parentSha) {
      throw new Error(
        `Conflicting hotfix history at ${tag.name}. Expected ${formatReleaseTag(packageName, expected)} after a source commit following ${history[previous.index].sha}.`
      );
    }
    verifyReleaseTag(git, sha, tag);
    verifyHotfixCommit(git, { sha, parentSha, packageName, version, previousVersion: previous.version }, manifestsAt);
    if (
      readHotfixContributions(cwd, git, packageName, previous, history.slice(previous.index + 1, index)).length === 0
    ) {
      throw new Error(`Published hotfix ${tag.name} requires unreleased image impact for the selected app.`);
    }
    published.set(version, {
      candidateSha: sha,
      sourceSha: parentSha,
      tag: { name: tag.name, objectSha: tag.objectSha }
    });
    previous = { index, sha, version };
  }

  const taggedIndices = new Set(releases.map(({ index }) => index));
  for (let index = baseIndex + 1; index < history.length; index++) {
    const commit = history[index];
    if (!taggedIndices.has(index) && hasHotfixReleaseClaim(commit, packageName, targetVersion)) {
      throw new Error(`Hotfix release commit ${commit.sha} has no verified tag for ${packageName} ${targetVersion}.`);
    }
  }
  return { published, latest: previous };
};

export const inspectHotfixPlan = ({
  cwd,
  selection,
  activeBranches,
  git = gitIn(cwd),
  savedAttempt,
  expectedCandidateSha
}: HotfixPlanOptions): {
  plan: HotfixVersionPlan;
  app?: AppVersionPlan;
  priorHotfixTags?: readonly HotfixTagEvidence[];
} => {
  const { baseTag, branchRef, sourceSha } = selection;
  requireSha('source', sourceSha);
  if (!branchRef.startsWith('refs/heads/')) {
    throw new Error(
      `Provide a full branch ref under refs/heads/ for the hotfix. Received ${JSON.stringify(branchRef)}.`
    );
  }
  if (branchRef === 'refs/heads/main') throw new Error('Hotfix planning requires a separate branch from main.');

  const tip = readHotfixBranchTip(git, branchRef);
  if (!savedAttempt && expectedCandidateSha === undefined && tip !== sourceSha) {
    throw new Error(`Hotfix source SHA ${sourceSha} must match the tip of ${branchRef} at ${tip}.`);
  }
  requireFullHistory(git);
  const history = firstParentHistory(git, tip);
  const tags = readReleaseTags(git);
  const base = readStableReleaseBase(git, history, baseTag, tags);
  const { packageName, baseVersion } = base;
  const targetVersion = hotfixTargetVersion(baseVersion);
  const bindings = activeBranches.filter(
    (line) => line.packageName === packageName && line.targetVersion === targetVersion
  );
  if (bindings.length !== 1 || bindings[0].branchRef !== branchRef) {
    throw new Error(
      `Hotfix selection requires ${branchRef} to be the only active branch for ${packageName} ${targetVersion}.`
    );
  }

  const line = { ...base, branchRef, sourceSha, targetVersion };
  const manifestsAt = createManifestReader(git, { requireStableVersion: false });
  const { published, latest } = readPublishedHotfixes(cwd, git, history, tags, line, manifestsAt);
  const releasePlan = (version: string, candidateSha: string | null) => {
    const priorHotfixTags = [];
    for (const [publishedVersion, { tag }] of published) {
      if (publishedVersion === version) break;
      priorHotfixTags.push(tag);
    }
    return {
      plan: {
        ...line,
        status: 'release' as const,
        version,
        gitTag: formatReleaseTag(packageName, version),
        candidateSha
      },
      priorHotfixTags
    };
  };

  if (savedAttempt && (Object.keys(line) as (keyof HotfixLine)[]).some((key) => savedAttempt[key] !== line[key])) {
    throw new Error('Saved hotfix attempt must match the verified app, base, target, branch and source.');
  }
  const candidateSha = savedAttempt?.candidateSha ?? expectedCandidateSha;
  let attemptedVersion = savedAttempt?.version;
  if (candidateSha !== undefined) {
    requireSha('saved hotfix candidate', candidateSha);
    attemptedVersion ??= manifestsAt(candidateSha).get(packageName)?.manifest.version;
    if (!attemptedVersion) throw new Error(`Saved hotfix candidate ${candidateSha} has no version for ${packageName}.`);
    const release = published.get(attemptedVersion);
    if (release !== undefined) {
      if (release.candidateSha !== candidateSha || release.sourceSha !== sourceSha) {
        throw new Error(`Published hotfix ${attemptedVersion} conflicts with the saved source or candidate.`);
      }
      return releasePlan(attemptedVersion, candidateSha);
    }
    if (tip !== sourceSha) {
      throw new Error(`Saved hotfix attempt is stale. ${branchRef} advanced from ${sourceSha} to ${tip}.`);
    }
  }

  const source = manifestsAt(sourceSha).get(packageName);
  if (!source) {
    throw new Error(`Hotfix source SHA ${sourceSha} has no deployable app manifest for ${packageName}.`);
  }
  if (source.manifest.version !== latest.version) {
    throw new Error(
      `Hotfix source SHA ${sourceSha} must declare the latest verified version ${latest.version} for ${packageName}. Found ${source.manifest.version}.`
    );
  }
  const contributions = readHotfixContributions(cwd, git, packageName, latest, history.slice(latest.index + 1));
  if (contributions.length === 0) {
    if (candidateSha !== undefined)
      throw new Error('Saved hotfix attempt requires unreleased image impact for the selected app.');
    return { plan: { ...line, status: 'no-release', version: null, gitTag: null, candidateSha: null } };
  }

  const version = calculateHotfixVersion(baseVersion, latest.sha === base.baseSha ? undefined : latest.version);
  if (candidateSha === undefined) {
    return {
      ...releasePlan(version, null),
      app: {
        packageName,
        baselineSha: latest.sha,
        currentVersion: latest.version,
        proposedVersion: version,
        bump: 'patch',
        contributions
      }
    };
  }
  if (attemptedVersion !== version) {
    throw new Error(`Saved hotfix version ${attemptedVersion} conflicts with the verified next version ${version}.`);
  }
  verifyHotfixCommit(
    git,
    { sha: candidateSha, parentSha: sourceSha, packageName, version, previousVersion: latest.version },
    manifestsAt
  );
  return releasePlan(version, candidateSha);
};

export const createHotfixReleasePlan = (options: HotfixPlanOptions) => inspectHotfixPlan(options).plan;
