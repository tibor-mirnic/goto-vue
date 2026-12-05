import { readHistoricalReleaseVersions } from './changesets.ts';
import { formatReleaseCommit, formatReleaseTag } from './evidence.ts';
import { type ReleaseHistory, gitIn, readReleaseHistory } from './history.ts';
import { mapReleaseImpact } from './impact.ts';
import { type AppReleaseChanges, type AppVersionPlan, groupReleaseChanges } from './versions.ts';

export { createHotfixReleasePlan } from './hotfixPlan.ts';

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

type StableReleaseOptions = Parameters<typeof readReleaseHistory>[0];
export type StableReleaseSelection = {
  history: ReleaseHistory;
  changes: readonly AppReleaseChanges[];
};

const withStableSelection = async <Result>(
  options: StableReleaseOptions,
  inspect: (selection: StableReleaseSelection) => Result | Promise<Result>,
  report?: ReportProgress
): Promise<Result> => {
  report?.('Starting', 'release history');
  const history = readReleaseHistory(options);
  const packageNames = Object.keys(history.apps).sort((left, right) => left.localeCompare(right, 'en'));
  report?.('Completed', 'release history', packageNames);

  report?.('Starting', 'image impact');
  const impact = mapReleaseImpact({ cwd: options.cwd, history });
  report?.('Completed', 'image impact', Array.from(new Set(impact.flatMap(({ apps }) => Object.keys(apps)))).sort());

  report?.('Starting', 'release version calculation');
  const changes = await groupReleaseChanges({ cwd: options.cwd, history, impact });
  const result = await inspect({ history, changes });
  report?.(
    'Completed',
    'release version calculation',
    changes.map(({ packageName }) => packageName)
  );
  return result;
};

export const selectStableRelease = (options: StableReleaseOptions, report?: ReportProgress) =>
  withStableSelection(options, (selection) => selection, report);

export const projectStableRelease = (history: ReleaseHistory, releases: readonly AppVersionPlan[]): ReleasePlan => {
  const releasesByName = new Map(releases.map((app) => [app.packageName, app]));
  const packageNames = Object.keys(history.apps).sort((left, right) => left.localeCompare(right, 'en'));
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

export const previewStableRelease = async (cwd: string, { history, changes }: StableReleaseSelection) =>
  projectStableRelease(history, await readHistoricalReleaseVersions(gitIn(cwd), history.sourceSha, changes));

export const createReleasePlan = (options: StableReleaseOptions, report?: ReportProgress) =>
  withStableSelection(options, (selection) => previewStableRelease(options.cwd, selection), report);
