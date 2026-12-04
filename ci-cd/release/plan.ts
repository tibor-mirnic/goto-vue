import { formatReleaseCommitMessage, formatReleaseTag } from './evidence.ts';
import { readReleaseHistory } from './history.ts';
import { mapReleaseImpact } from './impact.ts';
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
  | { status: 'release'; releaseCommitMessage: string; gitTags: readonly string[] }
  | { status: 'no-release'; releaseCommitMessage: null; gitTags: readonly [] }
);

type Stage = 'release history' | 'image impact' | 'release version calculation';
type ReportProgress = (state: 'Starting' | 'Completed', stage: Stage, packageNames?: readonly string[]) => void;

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
    return { sourceSha, status: 'no-release', apps, releaseCommitMessage: null, gitTags: [] };
  }
  return {
    sourceSha,
    status: 'release',
    apps,
    releaseCommitMessage: formatReleaseCommitMessage(releases),
    gitTags: releases.map(({ packageName, proposedVersion }) => formatReleaseTag(packageName, proposedVersion))
  };
};
