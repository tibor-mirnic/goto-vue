import { formatReleaseCommit, formatReleaseTag, readStableReleaseBase } from './evidence.ts';
import { firstParentHistory, gitIn, readReleaseHistory, requireFullHistory, requireSha } from './history.ts';
import { hotfixTargetVersion } from './hotfixVersions.ts';
import { mapReleaseImpact } from './impact.ts';
import { createManifestReader } from './manifests.ts';
import { type AppVersionPlan, calculateReleaseVersions } from './versions.ts';

type UnaffectedApp = Pick<AppVersionPlan, 'packageName' | 'baselineSha' | 'currentVersion'> & {
  proposedVersion: null;
  bump: null;
  contributions: readonly [];
};

export type ReleasePlan = {
  sourceSha: string;
  apps: readonly (AppVersionPlan | UnaffectedApp)[];
} & (
  | { status: 'release'; releaseCommitSubject: string; releaseCommitMessage: string; gitTags: readonly string[] }
  | { status: 'no-release'; releaseCommitSubject: null; releaseCommitMessage: null; gitTags: readonly [] }
);

type Stage = 'release history' | 'image impact' | 'release version calculation';
type ReportProgress = (state: 'Starting' | 'Completed', stage: Stage, packageNames?: readonly string[]) => void;

type HotfixSelection = { baseTag: string; branchRef: string; sourceSha: string };
type HotfixBranchBinding = { packageName: string; targetVersion: string; branchRef: string };

type HotfixPlanOptions = {
  cwd: string;
  selection: HotfixSelection;
  // This configuration comes from the trusted runner independently of the requested selection.
  activeBranches: readonly HotfixBranchBinding[];
};

export const createHotfixReleasePlan = ({ cwd, selection, activeBranches }: HotfixPlanOptions) => {
  const { baseTag, branchRef, sourceSha } = selection;
  requireSha('source', sourceSha);
  if (!branchRef.startsWith('refs/heads/')) {
    throw new Error(
      `Provide a full branch ref under refs/heads/ for the hotfix. Received ${JSON.stringify(branchRef)}.`
    );
  }
  if (branchRef === 'refs/heads/main') throw new Error('Hotfix planning requires a separate branch from main.');

  const git = gitIn(cwd);
  git('check-ref-format', branchRef);
  requireFullHistory(git);
  const branch = git('for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', branchRef)
    .split('\n')
    .find((line) => line.startsWith(`${branchRef}\0`));
  if (!branch) throw new Error(`Missing hotfix branch ${branchRef}.`);
  const [, tip, symbolicTarget] = branch.split('\0');
  if (symbolicTarget) throw new Error(`Hotfix branch ${branchRef} must be a direct branch ref.`);
  if (tip !== sourceSha)
    throw new Error(`Hotfix source SHA ${sourceSha} must match the tip of ${branchRef} at ${tip}.`);

  const base = readStableReleaseBase(git, firstParentHistory(git, sourceSha), baseTag);
  const { packageName } = base;
  const targetVersion = hotfixTargetVersion(base.baseVersion);
  const bindings = activeBranches.filter(
    (line) => line.packageName === packageName && line.targetVersion === targetVersion
  );
  if (bindings.length !== 1 || bindings[0].branchRef !== branchRef) {
    throw new Error(
      `Hotfix selection requires ${branchRef} to be the only active branch for ${packageName} ${targetVersion}.`
    );
  }

  const sourceApps = createManifestReader(git, { requireStableVersion: false })(sourceSha);
  if (!sourceApps.has(packageName)) {
    throw new Error(`Hotfix source SHA ${sourceSha} has no deployable app manifest for ${packageName}.`);
  }
  return { ...base, branchRef, sourceSha, targetVersion };
};

export const createReleasePlan = async (
  options: Parameters<typeof readReleaseHistory>[0],
  report?: ReportProgress
): Promise<ReleasePlan> => {
  report?.('Starting', 'release history');
  const history = readReleaseHistory(options);
  const packageNames = Object.keys(history.apps).sort((left, right) => left.localeCompare(right, 'en'));
  report?.('Completed', 'release history', packageNames);

  report?.('Starting', 'image impact');
  const impact = mapReleaseImpact({ cwd: options.cwd, history });
  report?.('Completed', 'image impact', Array.from(new Set(impact.flatMap(({ apps }) => Object.keys(apps)))).sort());

  report?.('Starting', 'release version calculation');
  const releases = await calculateReleaseVersions({ history, impact });
  report?.(
    'Completed',
    'release version calculation',
    releases.map(({ packageName }) => packageName)
  );

  const releasesByName = new Map(releases.map((app) => [app.packageName, app]));
  const apps = packageNames.map((packageName): AppVersionPlan | UnaffectedApp => {
    const { baselineSha, currentVersion } = history.apps[packageName];
    return (
      releasesByName.get(packageName) ?? {
        packageName,
        baselineSha,
        currentVersion,
        proposedVersion: null,
        bump: null,
        contributions: []
      }
    );
  });
  const { sourceSha } = history;
  if (releases.length === 0) {
    return {
      sourceSha,
      status: 'no-release',
      apps,
      releaseCommitSubject: null,
      releaseCommitMessage: null,
      gitTags: []
    };
  }
  return {
    sourceSha,
    status: 'release',
    apps,
    ...formatReleaseCommit(releases),
    gitTags: releases.map(({ packageName, proposedVersion }) => formatReleaseTag(packageName, proposedVersion))
  };
};
