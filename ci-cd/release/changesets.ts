import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { applyReleasePlan } from '@changesets/apply-release-plan';
import { assembleReleasePlan } from '@changesets/assemble-release-plan';
import { defaultConfig, validateConfig } from '@changesets/config';
import { readChangesets } from '@changesets/read';

import { getReleasePackages, withHistoricalChangesetWorkspace } from './changesetWorkspace.ts';
import { readRegularSourceFile } from './gitTree.ts';
import type { HotfixVersionPlan } from './hotfixPlan.ts';
import { type AppManifests, type Git, createManifestReader } from './manifests.ts';
import { runReleaseTool } from './releaseTools.ts';
import {
  type AppReleaseChanges,
  type AppReleaseIntent,
  type ChangesetInput,
  expectedStableVersion,
  projectAppVersion
} from './versions.ts';

export const checkChangesetDirectory = async (cwd: string) => {
  const directory = join(cwd, '.changeset');
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('The source checkout must contain a .changeset directory.');
  }
  if (lstatSync(join(directory, 'pre.json'), { throwIfNoEntry: false })) {
    throw new Error('The source checkout contains prerelease state at .changeset/pre.json.');
  }
  const pending = await readChangesets(cwd);
  if (pending.length) {
    throw new Error(`The checkout contains unexpected Changesets input: ${pending.map(({ id }) => id).join(', ')}.`);
  }
};

const configPath = '.changeset/config.json';
type Packages = Parameters<typeof assembleReleasePlan>[1];
type Config = Parameters<typeof assembleReleasePlan>[2];

const parseChangesetConfig = (source: string, packages: Packages): Config => {
  let written: unknown;
  try {
    written = JSON.parse(source);
  } catch (error) {
    throw new Error(`Invalid ${configPath}. ${error instanceof Error ? error.message : String(error)}`, {
      cause: error
    });
  }
  const { config, errors } = validateConfig(written, packages);
  if (!config) throw new Error(`Invalid ${configPath}.\n${errors.join('\n')}`);
  return config;
};

const verifyPackagePaths = (packages: Packages, apps: readonly AppReleaseIntent[], manifests: AppManifests) => {
  const directories = new Map(packages.packages.map(({ packageJson, dir }) => [packageJson.name, dir]));
  for (const { packageName } of apps) {
    const path = manifests.get(packageName)?.path;
    if (!path || directories.get(packageName) !== join(packages.rootDir, dirname(path))) {
      throw new Error(`Changesets must release ${packageName} from ${path ?? 'its source manifest'}.`);
    }
  }
};

const assembleChangesets = (
  packages: Packages,
  config: Config,
  apps: readonly AppReleaseIntent[],
  changesets: ChangesetInput[],
  hotfix?: Extract<HotfixVersionPlan, { status: 'release' }>
) => {
  const byName = (left: { name: string }, right: { name: string }) => left.name.localeCompare(right.name, 'en');
  const expected = apps
    .map((app) => ({
      name: app.packageName,
      type: app.bump,
      oldVersion: app.currentVersion,
      newVersion: hotfix?.version ?? expectedStableVersion(app)
    }))
    .sort(byName);
  const snapshot = hotfix ? { tag: hotfix.version.slice(hotfix.targetVersion.length + 1) } : undefined;
  const effectiveConfig = snapshot
    ? { ...config, snapshot: { useCalculatedVersion: true, prereleaseTemplate: '{tag}' } }
    : config;
  const releasePlan = assembleReleasePlan(changesets, packages, effectiveConfig, undefined, snapshot);
  const actual = releasePlan.releases
    .map(({ name, type, oldVersion, newVersion }) => ({
      name,
      type,
      oldVersion,
      newVersion
    }))
    .sort(byName);
  if (!isDeepStrictEqual(expected, actual)) {
    const describe = (entries: typeof actual) =>
      entries
        .map(({ name, type, oldVersion, newVersion }) => `${name} ${type} ${oldVersion} → ${newVersion}`)
        .join(', ');
    throw new Error(
      `Changesets differs from the release plan.\nExpected: ${describe(expected)}\nActual: ${describe(actual)}`
    );
  }

  const versions = new Map(releasePlan.releases.map(({ name, newVersion }) => [name, newVersion]));
  return {
    apps: apps.map((app) => projectAppVersion(app, versions.get(app.packageName)!)),
    application: { releasePlan, packages, config: effectiveConfig, snapshot: snapshot ? true : undefined }
  };
};

export const readHistoricalReleaseVersions = async (
  git: Git,
  sourceSha: string,
  changes: readonly AppReleaseChanges[]
) => {
  const sourceConfig = readRegularSourceFile(git, sourceSha, configPath);
  if (sourceConfig === undefined && changes.length === 0) return [];
  return withHistoricalChangesetWorkspace(git, sourceSha, (packages) => {
    const config =
      sourceConfig === undefined
        ? { ...defaultConfig, privatePackages: { version: true, tag: false } }
        : parseChangesetConfig(sourceConfig, packages);
    if (changes.length === 0) return [];
    verifyPackagePaths(packages, changes, createManifestReader(git)(sourceSha));
    return assembleChangesets(
      packages,
      config,
      changes,
      changes.map(({ changeset }) => changeset)
    ).apps;
  });
};

export const assembleCandidateChangesets = async (
  cwd: string,
  git: Git,
  sourceSha: string,
  manifests: AppManifests,
  apps: readonly AppReleaseIntent[],
  changesets: ChangesetInput[],
  hotfix?: Extract<HotfixVersionPlan, { status: 'release' }>
) => {
  await checkChangesetDirectory(cwd);
  const packages = await getReleasePackages(cwd);
  verifyPackagePaths(packages, apps, manifests);
  const configFile = join(cwd, configPath);
  const sourceConfig = readRegularSourceFile(git, sourceSha, configPath);
  if (
    sourceConfig === undefined ||
    !lstatSync(configFile, { throwIfNoEntry: false })?.isFile() ||
    readFileSync(configFile, 'utf8') !== sourceConfig
  ) {
    throw new Error(`${configPath} must be a regular file with its original source contents.`);
  }
  const config = parseChangesetConfig(sourceConfig, packages);
  if (config.commit !== false) throw new Error(`Set commit to false in ${configPath} before versioning.`);

  for (const { id } of changesets) {
    const path = `.changeset/${id}.md`;
    if (lstatSync(join(cwd, path), { throwIfNoEntry: false })) {
      throw new Error(`Generated Changesets input conflicts with an existing path at ${path}.`);
    }
  }
  return assembleChangesets(packages, config, apps, changesets, hotfix);
};

const modulePath = fileURLToPath(import.meta.url);
type ChangesetsApplication = Awaited<ReturnType<typeof assembleCandidateChangesets>>['application'];

// Keep the checkout's cwd, Git environment and changelog module output isolated from the caller.
export const applyCandidateChangesets = (cwd: string, env: NodeJS.ProcessEnv, application: ChangesetsApplication) =>
  runReleaseTool(cwd, env, [modulePath], JSON.stringify(application));

if (import.meta.main) {
  const { releasePlan, packages, config, snapshot }: ChangesetsApplication = JSON.parse(readFileSync(0, 'utf8'));
  // In apply-release-plan, ignore skips on-disk changeset consumption after applying the assembled plan.
  // An input that appears during rendering must survive for candidate verification to reject it.
  const applicationConfig = { ...config, ignore: [...config.ignore, ...releasePlan.releases.map(({ name }) => name)] };
  await applyReleasePlan(releasePlan, packages, applicationConfig, snapshot, dirname(modulePath));
}
