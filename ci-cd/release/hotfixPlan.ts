import {
  findVerifiedStableReleaseMetadata,
  formatReleaseTag,
  hasHotfixReleaseClaim,
  readHotfixImpactPolicy,
  readReleaseTags,
  readStableReleaseBase,
  releaseTagsByCommit,
  verifyHotfixCommit,
  verifyReleaseTag
} from './evidence.ts';
import { type HistoryCommit, firstParentHistory, gitIn, requireFullHistory, requireSha } from './history.ts';
import { calculateHotfixVersion, hotfixTargetVersion, parseHotfixVersion } from './hotfixVersions.ts';
import { mapHistoricalHotfixImpact, mapReleaseImpact } from './impact.ts';
import { type Git, createManifestReader, packageNamePattern, versionPattern } from './manifests.ts';
import { readStableBranchRef } from './stableBranch.ts';
import type { AppVersionPlan } from './versions.ts';

type HotfixSelection = { baseTag: string; branchRef: string; sourceSha: string };
type HotfixBranchBinding = { packageName: string; targetVersion: string; branchRef: string };
type HotfixLine = ReturnType<typeof readStableReleaseBase> &
  HotfixSelection &
  Pick<HotfixBranchBinding, 'targetVersion'>;
export type HotfixTagEvidence = { name: string; objectSha: string };

export type HotfixSelectionOptions = {
  selection: HotfixSelection;
  // The trusted runner supplies the branch bindings independently of the request.
  activeBranches: readonly HotfixBranchBinding[];
};

type HotfixPlanOptions = HotfixSelectionOptions & {
  cwd: string;
  git?: Git;
  expectedCandidateSha?: string;
};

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
const canonicalHotfixTag = new RegExp(`^(${packageNamePattern})-(${versionPattern}-hotfix\\.[0-9]+)$`);

type ReleaseTags = ReturnType<typeof readReleaseTags>;
type HotfixTag = { tag: ReleaseTags[number]; version: string };
type HotfixBaseline = { index: number; sha: string; version: string };
type HotfixReleaseLine = Pick<HotfixLine, 'baseSha' | 'baseVersion' | 'packageName' | 'targetVersion'>;
type HotfixVerification = HotfixReleaseLine & { baseIndex: number; verified: HotfixBaseline | undefined };

const readHotfixContributions = (
  cwd: string,
  git: Git,
  packageName: string,
  baseline: { sha: string; version: string },
  history: readonly HistoryCommit[],
  releaseShas: ReadonlySet<string>,
  policy: ReturnType<typeof readHotfixImpactPolicy> = 'current'
) => {
  const historical = policy === 'historical';
  const commits = historical ? history : history.filter(({ sha }) => !releaseShas.has(sha));
  if (commits.length === 0) return [];
  const mapImpact = historical ? mapHistoricalHotfixImpact : mapReleaseImpact;
  const impact = mapImpact({
    cwd,
    git,
    history: {
      sourceSha: history[history.length - 1].sha,
      apps: {
        [packageName]: { packageName, baselineSha: baseline.sha, currentVersion: baseline.version, commits }
      }
    }
  });
  return impact.flatMap(({ sha, subject, apps }) =>
    Object.hasOwn(apps, packageName) ? [{ sha, subject, reasons: apps[packageName] }] : []
  );
};

const hotfixTagsForLine = (refs: ReleaseTags, { packageName, targetVersion }: HotfixReleaseLine): HotfixTag[] => {
  const stems = [
    formatReleaseTag(packageName, `${targetVersion}-hotfix`),
    formatReleaseTag(packageName, `v${targetVersion}-hotfix`)
  ];
  return refs.flatMap((tag) => {
    if (!stems.some((stem) => tag.name === stem || tag.name.startsWith(`${stem}.`))) return [];
    const taggedApp = versionedTag.exec(tag.name)?.[1];
    if (taggedApp !== undefined && taggedApp !== packageName) return [];
    return [{ tag, version: tag.name.slice(packageName.length + 1) }];
  });
};

const requireHotfixTagScope = (
  git: Git,
  { baseSha, baseIndex, packageName, targetVersion }: HotfixVerification,
  { tag, version }: HotfixTag,
  index: number | undefined
) => {
  if (parseHotfixVersion(version)?.targetVersion !== targetVersion) {
    throw new Error(`Invalid hotfix tag ${tag.name} for ${packageName} ${targetVersion}.`);
  }
  if (!tag.annotated) verifyReleaseTag(git, tag.targetSha || tag.objectSha, tag);
  if (index === undefined || index <= baseIndex) {
    throw new Error(`Hotfix tag ${tag.name} must be on the selected first-parent history after base ${baseSha}.`);
  }
  return index;
};

const startHotfixVerification = (line: HotfixReleaseLine, indices: ReadonlyMap<string, number>): HotfixVerification => {
  const baseIndex = indices.get(line.baseSha)!;
  return { ...line, baseIndex, verified: { index: baseIndex, sha: line.baseSha, version: line.baseVersion } };
};

const findSiblingHotfixes = (
  git: Git,
  history: readonly HistoryCommit[],
  indices: ReadonlyMap<string, number>,
  refs: ReleaseTags,
  tagsByCommit: ReturnType<typeof releaseTagsByCommit>,
  selected: HotfixVerification
) => {
  const branchRefs: ReleaseTags = [];
  const tagIndices = new Map<string, number>();
  for (const [sha, tags] of tagsByCommit) {
    for (const tag of tags) {
      branchRefs.push(tag);
      tagIndices.set(tag.name, indices.get(sha)!);
    }
  }
  const tagNames = new Set(refs.map(({ name }) => name));
  const checked = new Set([formatReleaseTag(selected.packageName, selected.targetVersion)]);
  const siblings = [];
  for (const { name } of branchRefs) {
    const match = canonicalHotfixTag.exec(name);
    if (!match) continue;
    const [, packageName, version] = match;
    const parsed = parseHotfixVersion(version);
    if (!parsed) continue;
    const { targetVersion } = parsed;
    const key = formatReleaseTag(packageName, targetVersion);
    if (checked.has(key)) continue;
    checked.add(key);

    const [major, minor, patch] = targetVersion.split('.');
    if (patch === '0') continue;
    const baseVersion = `${major}.${minor}.${Number(patch) - 1}`;
    const canonicalBase = formatReleaseTag(packageName, baseVersion);
    const baseTag = tagNames.has(canonicalBase) ? canonicalBase : formatReleaseTag(packageName, `v${baseVersion}`);
    try {
      const base = readStableReleaseBase(git, history, baseTag, refs);
      const line = startHotfixVerification({ ...base, targetVersion }, indices);
      const byCommit = new Map<number, HotfixTag[]>();
      for (const claim of hotfixTagsForLine(branchRefs, line)) {
        const index = tagIndices.get(claim.tag.name)!;
        const claims = byCommit.get(index);
        if (claims) claims.push(claim);
        else byCommit.set(index, [claim]);
      }
      siblings.push({ line, candidates: Array.from(byCommit, ([index, claims]) => ({ index, claims })) });
    } catch {
      // A sibling without a verified first-parent stable base supplies no release metadata.
    }
  }
  return siblings;
};

const requireTaggedHotfixClaims = (
  commits: readonly HistoryCommit[],
  { packageName, targetVersion }: HotfixReleaseLine,
  taggedShas?: ReadonlySet<string>
) => {
  for (const commit of commits) {
    if (!taggedShas?.has(commit.sha) && hasHotfixReleaseClaim(commit, packageName, targetVersion)) {
      throw new Error(`Hotfix release commit ${commit.sha} has no verified tag for ${packageName} ${targetVersion}.`);
    }
  }
};

const readPublishedHotfixes = (
  cwd: string,
  git: Git,
  history: readonly HistoryCommit[],
  refs: ReleaseTags,
  selection: HotfixReleaseLine,
  manifestsAt: ReturnType<typeof createManifestReader>
) => {
  const indices = new Map(history.map(({ sha }, index) => [sha, index]));
  const selected = startHotfixVerification(selection, indices);
  const selectedTags = hotfixTagsForLine(refs, selected).map((candidate) => ({
    claims: [candidate],
    index: requireHotfixTagScope(git, selected, candidate, indices.get(candidate.tag.targetSha))
  }));
  const tagsByCommit = releaseTagsByCommit(git, refs, indices);
  const lines = [
    { line: selected, candidates: selectedTags },
    ...findSiblingHotfixes(git, history, indices, refs, tagsByCommit, selected)
  ];
  const earliestBase = Math.min(...lines.map(({ line }) => line.baseIndex));
  const releaseShas = findVerifiedStableReleaseMetadata(
    git,
    history.slice(earliestBase + 1),
    tagsByCommit,
    manifestsAt
  );
  const published = new Map<string, { candidateSha: string; sourceSha: string; tag: HotfixTagEvidence }>();

  // Each earlier hotfix must be classified before it can be omitted from another line's source interval.
  const candidates = lines.flatMap(({ line, candidates }) => candidates.map((candidate) => ({ ...candidate, line })));
  for (const { claims, index, line } of candidates.sort((left, right) => left.index - right.index)) {
    const previous = line.verified;
    if (!previous) continue;
    if (claims.length !== 1) {
      line.verified = undefined;
      continue;
    }
    const [{ tag, version }] = claims;
    const { baseIndex, baseVersion, packageName } = line;
    const { sha, parentSha } = history[index];
    try {
      if (line !== selected) requireHotfixTagScope(git, line, { tag, version }, index);
      const expected = calculateHotfixVersion(baseVersion, previous.index === baseIndex ? undefined : previous.version);
      if (version !== expected || index <= previous.index + 1 || !parentSha) {
        throw new Error(
          `Conflicting hotfix history at ${tag.name}. Expected ${formatReleaseTag(packageName, expected)} after a source commit following ${previous.sha}.`
        );
      }
      const annotation = verifyReleaseTag(git, sha, tag);
      verifyHotfixCommit(git, { sha, parentSha, packageName, version, previousVersion: previous.version }, manifestsAt);
      const sources = history.slice(previous.index + 1, index);
      if (line !== selected) requireTaggedHotfixClaims(sources, line);
      const policy = readHotfixImpactPolicy(annotation, tag.name);
      if (readHotfixContributions(cwd, git, packageName, previous, sources, releaseShas, policy).length === 0) {
        throw new Error(`Published hotfix ${tag.name} requires unreleased image impact for the selected app.`);
      }
      line.verified = { index, sha, version };
      releaseShas.add(sha);
      if (line === selected) {
        published.set(version, {
          candidateSha: sha,
          sourceSha: parentSha,
          tag: { name: tag.name, objectSha: tag.objectSha }
        });
      }
    } catch (error) {
      if (line === selected) throw error;
      line.verified = undefined;
    }
  }

  const selectedReleaseShas = new Set(selectedTags.map(({ index }) => history[index].sha));
  requireTaggedHotfixClaims(history.slice(selected.baseIndex + 1), selected, selectedReleaseShas);
  return { published, latest: selected.verified!, releaseShas };
};

export const inspectHotfixPlan = ({
  cwd,
  selection,
  activeBranches,
  git = gitIn(cwd),
  expectedCandidateSha: candidateSha
}: HotfixPlanOptions): {
  plan: HotfixVersionPlan;
  app?: AppVersionPlan;
  priorHotfixTags?: readonly HotfixTagEvidence[];
  publishedHotfixTagSha?: string;
} => {
  const { baseTag, branchRef, sourceSha } = selection;
  requireSha('source', sourceSha);
  if (!branchRef.startsWith('refs/heads/')) {
    throw new Error(
      `Provide a full branch ref under refs/heads/ for the hotfix. Received ${JSON.stringify(branchRef)}.`
    );
  }
  const stableRef = readStableBranchRef(git, sourceSha);
  if (branchRef === stableRef) {
    throw new Error(`Hotfix planning requires a separate branch from ${stableRef.slice('refs/heads/'.length)}.`);
  }

  const tip = readHotfixBranchTip(git, branchRef);
  if (candidateSha === undefined && tip !== sourceSha) {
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
  const { published, latest, releaseShas } = readPublishedHotfixes(cwd, git, history, tags, line, manifestsAt);
  const releasePlan = (version: string, candidateSha: string | null, publishedHotfixTagSha?: string) => {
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
      priorHotfixTags,
      ...(publishedHotfixTagSha && { publishedHotfixTagSha })
    };
  };

  let attemptedVersion: string | undefined;
  if (candidateSha !== undefined) {
    requireSha('saved hotfix candidate', candidateSha);
    attemptedVersion = manifestsAt(candidateSha).get(packageName)?.manifest.version;
    if (!attemptedVersion) throw new Error(`Saved hotfix candidate ${candidateSha} has no version for ${packageName}.`);
    const release = published.get(attemptedVersion);
    if (release !== undefined) {
      if (release.candidateSha !== candidateSha || release.sourceSha !== sourceSha) {
        throw new Error(`Published hotfix ${attemptedVersion} conflicts with the saved source or candidate.`);
      }
      return releasePlan(attemptedVersion, candidateSha, release.tag.objectSha);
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
  const contributions = readHotfixContributions(
    cwd,
    git,
    packageName,
    latest,
    history.slice(latest.index + 1),
    releaseShas
  );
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
