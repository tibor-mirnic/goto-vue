import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { assembleReleasePlan } from '@changesets/assemble-release-plan';
import load from '@commitlint/load';
import parse from '@commitlint/parse';

import { hasReleaseCommitTitle } from './evidence.ts';
import type { HistoryCommit, ReleaseHistory } from './history.ts';
import type { CommitImpact } from './impact.ts';
import { versionPattern } from './manifests.ts';

type ReleaseBump = 'patch' | 'minor' | 'major';

type Contribution = {
  sha: string;
  subject: string;
  reasons: CommitImpact['apps'][string];
};

export type AppVersionPlan = {
  packageName: string;
  baselineSha: string;
  currentVersion: string;
  proposedVersion: string;
  bump: ReleaseBump;
  contributions: readonly Contribution[];
};

export type ChangesetInput = Parameters<typeof assembleReleasePlan>[0][number];
export type AppReleaseIntent = Omit<AppVersionPlan, 'proposedVersion'>;
export type AppReleaseChanges = AppReleaseIntent & { changeset: ChangesetInput };

type Options = { history: ReleaseHistory; impact: readonly CommitImpact[] };

const rootDir = fileURLToPath(new URL('../../', import.meta.url));
const commitlintConfig = join(rootDir, '.commitlintrc.json');

const loadBumpClassifier = async () => {
  const { rules, parserPreset } = await load({}, { file: commitlintConfig });
  const parserOptions = parserPreset?.parserOpts as Parameters<typeof parse>[2];
  const supportedTypes = rules['type-enum']?.[2];
  if (!parserOptions || !supportedTypes) {
    throw new Error(
      `Load a Conventional Commits parser preset and type enum in ${commitlintConfig} to calculate release versions.`
    );
  }

  return async (entry: HistoryCommit, affected: readonly string[]): Promise<ReleaseBump> => {
    const { sha, subject, message } = entry;
    const context = `Commit ${sha} affects ${affected.join(', ')}`;
    if (hasReleaseCommitTitle(entry)) {
      throw new Error(
        `${context}: release title requires verified release evidence for ${JSON.stringify(subject)}. Fetch all tags and verify publication.`
      );
    }
    let commit: Awaited<ReturnType<typeof parse>>;
    try {
      commit = await parse(message, undefined, parserOptions);
    } catch (cause) {
      throw new Error(`${context}: could not parse ${JSON.stringify(subject)}.`, { cause });
    }
    const stockRevert = commit.revert && commit.header === `Revert "${commit.revert.header}"`;
    const type = stockRevert ? 'revert' : commit.type;
    if (!type || (!stockRevert && !commit.subject?.trim())) {
      throw new Error(`${context}: expected a Conventional Commits header, received ${JSON.stringify(subject)}.`);
    }
    if (!supportedTypes.includes(type)) {
      throw new Error(`${context}: unsupported commit type ${JSON.stringify(type)} in ${JSON.stringify(subject)}.`);
    }
    if (commit.notes.length > 0) return 'major';
    return type === 'feat' ? 'minor' : 'patch';
  };
};

const bumpOrder = { patch: 0, minor: 1, major: 2 } as const;

export const createChangesetInput = (
  sourceSha: string,
  { packageName: name, bump: type, contributions }: AppReleaseIntent,
  snapshotVersion?: string
): ChangesetInput => {
  // The selected source makes IDs repeatable and keeps earlier inputs out of their history.
  const id = `release-${createHash('sha256')
    .update(JSON.stringify([sourceSha, name, snapshotVersion]))
    .digest('hex')}`;
  return { id, summary: contributions.map(({ subject }) => subject).join('\n\n'), releases: [{ name, type }] };
};

export const groupReleaseChanges = async ({ history, impact }: Options): Promise<AppReleaseChanges[]> => {
  const classifyBump = await loadBumpClassifier();
  const unreleasedShas = new Map(
    Object.values(history.apps).map(({ packageName, commits }) => [packageName, new Set(commits.map(({ sha }) => sha))])
  );
  const grouped = new Map<string, { bump: ReleaseBump; contributions: Contribution[] }>();
  for (const commit of impact) {
    const { sha, subject, apps } = commit;
    const affected = Object.keys(apps).filter((name) => unreleasedShas.get(name)?.has(sha));
    if (affected.length === 0) continue;

    const bump = await classifyBump(commit, affected);
    for (const name of affected) {
      const group = grouped.get(name) ?? { bump, contributions: [] };
      if (bumpOrder[bump] > bumpOrder[group.bump]) group.bump = bump;
      group.contributions.push({ sha, subject, reasons: apps[name] });
      grouped.set(name, group);
    }
  }

  return [...grouped]
    .sort(([left], [right]) => left.localeCompare(right, 'en'))
    .map(([packageName, group]) => {
      const { baselineSha, currentVersion } = history.apps[packageName];
      const app = { packageName, baselineSha, currentVersion, ...group };
      return { ...app, changeset: createChangesetInput(history.sourceSha, app) };
    });
};

const stableVersion = new RegExp(`^${versionPattern}$`);
const bumpIndex = { major: 0, minor: 1, patch: 2 } as const;

export const expectedStableVersion = ({ packageName, baselineSha, currentVersion, bump }: AppReleaseIntent) => {
  const parts = currentVersion.split('.').map(Number);
  const index = bumpIndex[bump];
  if (
    !stableVersion.test(currentVersion) ||
    !parts.every(Number.isSafeInteger) ||
    !Number.isSafeInteger(parts[index] + 1)
  ) {
    throw new Error(
      `Could not apply a ${bump} bump to ${packageName} at ${baselineSha} from version ${currentVersion}.`
    );
  }
  parts[index] += 1;
  parts.fill(0, index + 1);
  return parts.join('.');
};

export const projectAppVersion = (
  { packageName, baselineSha, currentVersion, bump, contributions }: AppReleaseIntent,
  proposedVersion: string
): AppVersionPlan => ({ packageName, baselineSha, currentVersion, proposedVersion, bump, contributions });

export const calculateReleaseVersions = async (options: Options): Promise<AppVersionPlan[]> =>
  (await groupReleaseChanges(options)).map((app) => projectAppVersion(app, expectedStableVersion(app)));
