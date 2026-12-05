import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { assembleReleasePlan } from '@changesets/assemble-release-plan';
import conventional from '@commitlint/config-conventional';
import { resolveFrom } from '@commitlint/load';
import parse from '@commitlint/parse';

import { hasReleaseCommitTitle } from './evidence.ts';
import { readRegularSourceFile } from './gitTree.ts';
import { type HistoryCommit, type ReleaseHistory, gitIn } from './history.ts';
import type { CommitImpact } from './impact.ts';
import { type Git, versionPattern } from './manifests.ts';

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

type Options = { cwd: string; history: ReleaseHistory; impact: readonly CommitImpact[] };

const commitlintConfig = '.commitlintrc.json';
const conventionalPreset = '@commitlint/config-conventional';
const angularPreset = '@commitlint/config-angular';
type ParserOptions = NonNullable<Parameters<typeof parse>[2]>;
type RuleCondition = 'always' | 'never';

const installedConventionalParser = async () => {
  const config = resolveFrom(conventionalPreset, fileURLToPath(import.meta.url));
  const parserUrl = pathToFileURL(resolveFrom(conventional.parserPreset, config)).href;
  const { default: preset }: { default: () => { parser: ParserOptions } } = await import(parserUrl);
  return preset().parser;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readClassificationRule = (
  value: unknown,
  location: string,
  name: string
): { condition: RuleCondition | undefined; argument: unknown } => {
  if (!Array.isArray(value) || ![0, 1, 2].includes(value[0])) {
    throw new Error(`Invalid ${name} rule in ${location}.`);
  }
  if (value[0] === 0) return { condition: undefined, argument: undefined };
  const condition: unknown = value[1];
  if (condition !== 'always' && condition !== 'never') {
    throw new Error(`Invalid ${name} rule in ${location}.`);
  }
  const argument: unknown = value[2];
  return { condition, argument };
};

const readCommitPolicy = (content: string | undefined, location: string) => {
  let config: unknown = {};
  try {
    if (content !== undefined) config = JSON.parse(content);
  } catch (cause) {
    throw new Error(`Invalid JSON in ${location}.`, { cause });
  }
  if (!isRecord(config)) throw new Error(`Expected a commitlint config object at ${location}.`);
  const { extends: extend, parserPreset, rules = {} } = config;
  const presets: unknown[] = Array.isArray(extend) ? extend : extend === undefined ? [] : [extend];
  if (presets.length > 1 || presets.some((name) => name !== conventionalPreset && name !== angularPreset)) {
    throw new Error(
      `${location} can extend only ${conventionalPreset} or ${angularPreset} for release classification.`
    );
  }
  if (parserPreset !== undefined && parserPreset !== conventional.parserPreset) {
    throw new Error(
      `Unsupported parserPreset in ${location}. Use a supported commitlint preset for release classification.`
    );
  }
  if (!isRecord(rules)) throw new Error(`Expected commitlint rules at ${location}.`);

  const angular = presets[0] === angularPreset;
  const configuredTypes = rules['type-enum'];
  const conventionalTypes = conventional.rules['type-enum'][2];
  const { condition, argument } =
    configuredTypes === undefined
      ? {
          condition: 'always',
          argument: angular ? conventionalTypes.filter((type) => type !== 'chore') : conventionalTypes
        }
      : readClassificationRule(configuredTypes, location, 'type-enum');
  if (condition !== undefined && (!Array.isArray(argument) || !argument.every((type) => typeof type === 'string'))) {
    throw new Error(`Expected a type-enum string array in ${location}.`);
  }
  const types = new Set(Array.isArray(argument) ? argument : []);
  const exclamation = rules['subject-exclamation-mark'];
  // Angular's historical preset leaves out chore and rejects a breaking header bang.
  const presetBangCondition = angular ? 'never' : undefined;
  const bangCondition =
    exclamation === undefined
      ? presetBangCondition
      : readClassificationRule(exclamation, location, 'subject-exclamation-mark').condition;
  return {
    angularParser: angular && parserPreset === undefined,
    allowedType: (type: string) => condition === undefined || types.has(type) === (condition === 'always'),
    bangCondition
  };
};

const angularParser: ParserOptions = { headerPattern: /^(\w*)(?:\((.*)\))?!?: (.*)$/ };

const createBumpClassifier = (git: Git) => {
  const policies = new Map<string | undefined, ReturnType<typeof readCommitPolicy>>();
  let conventionalParser: Promise<ParserOptions> | undefined;
  return async (entry: HistoryCommit, affected: readonly string[]): Promise<ReleaseBump> => {
    const { sha, subject, message } = entry;
    const context = `Commit ${sha} affects ${affected.join(', ')}`;
    if (hasReleaseCommitTitle(entry)) {
      throw new Error(
        `${context}: release title requires verified release evidence for ${JSON.stringify(subject)}. Fetch all tags and verify publication.`
      );
    }
    const content = readRegularSourceFile(git, sha, commitlintConfig);
    const policy = policies.get(content) ?? readCommitPolicy(content, `${sha}:${commitlintConfig}`);
    policies.set(content, policy);
    const parserOptions = policy.angularParser
      ? angularParser
      : await (conventionalParser ??= installedConventionalParser());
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
    if (!policy.allowedType(type)) {
      throw new Error(`${context}: unsupported commit type ${JSON.stringify(type)} in ${JSON.stringify(subject)}.`);
    }
    const bang = commit.header?.endsWith(`!: ${commit.subject}`) ?? false;
    if (policy.bangCondition === 'never' && bang) {
      throw new Error(`${context}: use a BREAKING CHANGE footer for ${JSON.stringify(subject)}.`);
    }
    if (policy.bangCondition === 'always' && !bang) {
      throw new Error(`${context}: expected a breaking change marker in ${JSON.stringify(subject)}.`);
    }
    if (bang || commit.notes.length > 0) return 'major';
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

export const groupReleaseChanges = async ({ cwd, history, impact }: Options): Promise<AppReleaseChanges[]> => {
  const classifyBump = createBumpClassifier(gitIn(cwd));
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
