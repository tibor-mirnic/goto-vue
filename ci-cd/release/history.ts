import { execFileSync } from 'node:child_process';

import { findReleases } from './evidence.ts';
import { type AppManifests, type Git, createManifestReader } from './manifests.ts';

export type HistoryCommit = {
  sha: string;
  parentSha: string | undefined;
  subject: string;
  message: string;
};

type Baseline = {
  baselineSha: string;
  currentVersion: string;
};

type AppHistory = Baseline & {
  packageName: string;
  commits: readonly HistoryCommit[];
};

type ReleaseHistoryOptions = {
  cwd: string;
  sourceSha: string;
  onboardingSha?: string;
};

export type ReleaseHistory = {
  sourceSha: string;
  apps: Record<string, AppHistory>;
};

const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const gitIn =
  (cwd: string, environment = process.env): Git =>
  (...args: string[]) => {
    try {
      return execFileSync('git', ['--no-replace-objects', ...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
        env: { ...environment, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' }
      });
    } catch (error) {
      const detail =
        error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr.trim() : '';
      throw new Error(`Git failed in ${cwd} while running git ${args.join(' ')}.${detail ? `\n${detail}` : ''}`, {
        cause: error
      });
    }
  };

export const requireSha = (name: string, sha: string) => {
  if (!fullSha.test(sha)) throw new Error(`Provide a full commit SHA for ${name}. Received ${JSON.stringify(sha)}.`);
};

export const requireFullHistory = (git: Git) => {
  if (git('rev-parse', '--is-shallow-repository').trim() === 'true') {
    throw new Error('Shallow checkout detected. Fetch full Git history and all tags before planning releases.');
  }
};

export const firstParentHistory = (git: Git, sourceSha: string) => {
  const fields = git(
    'log',
    '--first-parent',
    '--no-show-signature',
    '--no-notes',
    '-z',
    '--format=%H%x00%P%x00%s%x00%B',
    sourceSha,
    '--'
  ).split('\0');
  if (fields.length % 4 !== 1) throw new Error(`Could not read the first-parent history of source SHA ${sourceSha}.`);
  const commits: HistoryCommit[] = [];
  for (let index = 0; index < fields.length - 1; index += 4) {
    commits.push({
      sha: fields[index],
      parentSha: fields[index + 1].split(' ', 1)[0] || undefined,
      subject: fields[index + 2],
      message: fields[index + 3]
    });
  }
  if (commits[0]?.sha !== sourceSha) {
    throw new Error(`Source SHA ${sourceSha} must identify a commit object in local Git history.`);
  }
  return commits.reverse();
};

type LocatedBaseline = { index: number; currentVersion: string };

const addOnboardingBaselines = (
  git: Git,
  history: readonly HistoryCommit[],
  onboardingIndex: number,
  names: readonly string[],
  manifestsAt: (sha: string) => AppManifests,
  baselines: Map<string, LocatedBaseline>
) => {
  const onboardingSha = history[onboardingIndex].sha;
  const onboarding = manifestsAt(onboardingSha);
  const introducedLater = new Set<string>();
  for (const name of names) {
    const app = onboarding.get(name);
    if (app) baselines.set(name, { index: onboardingIndex, currentVersion: app.manifest.version });
    else introducedLater.add(name);
  }
  if (introducedLater.size === 0) return;

  const sourceSha = history[history.length - 1].sha;
  const changedManifests = new Set(
    git(
      'log',
      '--first-parent',
      '--full-history',
      '--no-show-signature',
      '--no-notes',
      '--format=%H',
      `${onboardingSha}..${sourceSha}`,
      '--',
      ':(top,glob)apps/*/package.json',
      ':(top,glob,exclude)apps/*-e2e/package.json'
    )
      .trim()
      .split('\n')
  );

  for (let index = onboardingIndex + 1; index < history.length; index += 1) {
    const { sha } = history[index];
    if (!changedManifests.has(sha)) continue;
    for (const [name, { manifest }] of manifestsAt(sha)) {
      // Include the introduction itself while using the version from its manifest.
      if (introducedLater.delete(name)) baselines.set(name, { index: index - 1, currentVersion: manifest.version });
    }
    if (introducedLater.size === 0) break;
  }
};

export const readReleaseHistory = ({ cwd, sourceSha, onboardingSha }: ReleaseHistoryOptions): ReleaseHistory => {
  requireSha('source', sourceSha);
  const git = gitIn(cwd);
  requireFullHistory(git);

  const history = firstParentHistory(git, sourceSha);
  const readManifests = createManifestReader(git);
  const sourceManifests = readManifests(sourceSha);
  const manifestsAt = (sha: string) => (sha === sourceSha ? sourceManifests : readManifests(sha));
  const { latest: baselines, releaseShas } = findReleases(git, history, manifestsAt);
  const unreleasedApps = Array.from(sourceManifests.keys()).filter((name) => !baselines.has(name));
  if (onboardingSha === undefined && unreleasedApps.length > 0) {
    throw new Error(
      `Supply an explicit onboarding SHA for apps without a first-parent release at ${sourceSha}: ${unreleasedApps.join(', ')}.`
    );
  }
  if (onboardingSha !== undefined) {
    requireSha('onboarding', onboardingSha);
    const index = history.findIndex(({ sha }) => sha === onboardingSha);
    if (index === -1) {
      throw new Error(`Onboarding SHA ${onboardingSha} is not on the first-parent history of source SHA ${sourceSha}.`);
    }
    if (unreleasedApps.length > 0) addOnboardingBaselines(git, history, index, unreleasedApps, manifestsAt, baselines);
  }

  const appHistory = Array.from(sourceManifests, ([packageName, { path, manifest }]): [string, AppHistory] => {
    const baseline = baselines.get(packageName);
    if (!baseline) {
      throw new Error(`Could not establish the first-parent baseline for ${packageName} at ${sourceSha}.`);
    }
    const { index, currentVersion } = baseline;
    if (manifest.version !== currentVersion) {
      throw new Error(
        `${path} at source SHA ${sourceSha} must declare its baseline version ${currentVersion}. Found ${manifest.version}. ` +
          'If this version was released, fetch all tags and verify publication.'
      );
    }
    return [
      packageName,
      {
        packageName,
        baselineSha: history[index].sha,
        currentVersion,
        commits: history.slice(index + 1).filter(({ sha }) => !releaseShas.has(sha))
      }
    ];
  });
  return { sourceSha, apps: Object.fromEntries(appHistory) };
};
