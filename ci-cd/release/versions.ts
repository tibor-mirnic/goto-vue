import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleReleasePlan } from '@changesets/assemble-release-plan';
import { defaultConfig } from '@changesets/config';
import load from '@commitlint/load';
import parse from '@commitlint/parse';

import workspaceManifest from '../../package.json' with { type: 'json' };
import { hasReleaseCommitTitle } from './evidence.ts';
import type { HistoryCommit, ReleaseHistory } from './history.ts';
import type { CommitImpact } from './impact.ts';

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

export const calculateReleaseVersions = async ({ history, impact }: Options): Promise<AppVersionPlan[]> => {
  const classifyBump = await loadBumpClassifier();
  const apps = Object.values(history.apps);
  const unreleasedShas = new Map(
    apps.map(({ packageName, commits }) => [packageName, new Set(commits.map(({ sha }) => sha))])
  );
  const changesets: Parameters<typeof assembleReleasePlan>[0] = [];
  const commitsBySha = new Map<string, CommitImpact>();
  for (const commit of impact) {
    const { sha, subject, apps } = commit;
    const affected = Object.keys(apps).filter((name) => unreleasedShas.get(name)?.has(sha));
    if (affected.length === 0) continue;

    const type = await classifyBump(commit, affected);
    changesets.push({ id: sha, summary: subject, releases: affected.map((name) => ({ name, type })) });
    commitsBySha.set(sha, commit);
  }

  const { releases } = assembleReleasePlan(
    changesets,
    {
      rootDir,
      tool: { type: 'pnpm' },
      // Image impact has already accounted for workspace dependencies.
      rootPackage: {
        dir: rootDir,
        packageJson: { name: workspaceManifest.name, version: workspaceManifest.version, private: true }
      },
      packages: apps.map(({ packageName, currentVersion }) => ({
        dir: join(rootDir, packageName),
        packageJson: { name: packageName, version: currentVersion, private: true }
      }))
    },
    { ...defaultConfig, privatePackages: { ...defaultConfig.privatePackages, version: true } },
    undefined
  );

  return releases
    .sort((left, right) => left.name.localeCompare(right.name, 'en'))
    .flatMap(({ name: packageName, type: bump, newVersion: proposedVersion, changesets: shas }) => {
      if (bump === 'none') return [];
      const { baselineSha, currentVersion } = history.apps[packageName];
      if (!proposedVersion || proposedVersion.split('.').some((part) => !Number.isSafeInteger(Number(part)))) {
        throw new Error(
          `Could not apply a ${bump} bump to ${packageName} at ${baselineSha} from version ${currentVersion}.`
        );
      }
      const contributions = shas.map((sha) => {
        const { subject, apps } = commitsBySha.get(sha)!;
        return { sha, subject, reasons: apps[packageName] };
      });
      return [{ packageName, baselineSha, currentVersion, proposedVersion, bump, contributions }];
    });
};
