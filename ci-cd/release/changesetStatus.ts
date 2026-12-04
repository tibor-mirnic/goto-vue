import { lstatSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { releaseChangesetId } from './changesets.ts';
import { runReleaseTool } from './releaseTools.ts';
import type { AppVersionPlan } from './versions.ts';

export const checkChangesetsStatus = async (cwd: string, env: NodeJS.ProcessEnv, apps: readonly AppVersionPlan[]) => {
  const outputDir = mkdtempSync(join(tmpdir(), 'goto-changesets-status-'));
  const outputPath = join(outputDir, 'status.json');
  try {
    await runReleaseTool(cwd, env, 'Changesets CLI', ['status', '--output', outputPath]);
    verifyChangesetsStatus(outputPath, apps);
  } finally {
    rmSync(outputPath, { force: true });
    rmdirSync(outputDir);
  }
};

export const checkChangesetDirectory = (directory: string, apps: readonly AppVersionPlan[]) => {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('The source checkout must contain a .changeset directory.');
  }
  if (lstatSync(join(directory, 'pre.json'), { throwIfNoEntry: false })) {
    throw new Error('The source checkout contains prerelease state at .changeset/pre.json.');
  }
  for (const { packageName } of apps) {
    const filename = `${releaseChangesetId(packageName)}.md`;
    if (lstatSync(join(directory, filename), { throwIfNoEntry: false })) {
      throw new Error(`The source checkout already contains .changeset/${filename}.`);
    }
  }
};

type StatusRelease = { name: string; type: string; oldVersion: string; newVersion: string };

const readStatusRelease = (entry: unknown): StatusRelease => {
  if (
    typeof entry !== 'object' ||
    entry === null ||
    !('name' in entry) ||
    typeof entry.name !== 'string' ||
    !('type' in entry) ||
    typeof entry.type !== 'string' ||
    !('oldVersion' in entry) ||
    typeof entry.oldVersion !== 'string' ||
    !('newVersion' in entry) ||
    typeof entry.newVersion !== 'string'
  ) {
    throw new Error('Changesets status returned an invalid release entry.');
  }
  const { name, type, oldVersion, newVersion } = entry;
  return { name, type, oldVersion, newVersion };
};

const readChangesetId = (entry: unknown) => {
  if (typeof entry !== 'object' || entry === null || !('id' in entry) || typeof entry.id !== 'string') {
    throw new Error('Changesets status returned an invalid changeset entry.');
  }
  return entry.id;
};

const byName = (left: StatusRelease, right: StatusRelease) => left.name.localeCompare(right.name, 'en');
const describe = (releases: readonly StatusRelease[]) =>
  releases
    .map(({ name, type, oldVersion, newVersion }) => `${name} ${type} ${oldVersion} → ${newVersion}`)
    .join(', ') || '(empty)';

const verifyChangesetsStatus = (outputPath: string, apps: readonly AppVersionPlan[]) => {
  const status: unknown = JSON.parse(readFileSync(outputPath, 'utf8'));
  if (
    typeof status !== 'object' ||
    status === null ||
    !('releases' in status) ||
    !Array.isArray(status.releases) ||
    !('changesets' in status) ||
    !Array.isArray(status.changesets)
  ) {
    throw new Error('Changesets status did not return releases and changesets.');
  }
  if ('preState' in status) throw new Error('Changesets status returned prerelease state.');

  const expected = apps
    .map(({ packageName: name, bump: type, currentVersion: oldVersion, proposedVersion: newVersion }) => ({
      name,
      type,
      oldVersion,
      newVersion
    }))
    .sort(byName);
  const actual = status.releases.map(readStatusRelease).sort(byName);
  if (!isDeepStrictEqual(expected, actual)) {
    throw new Error(
      `Changesets status differs from the release plan.\nExpected: ${describe(expected)}\nActual: ${describe(actual)}`
    );
  }

  const expectedIds = apps.map(({ packageName }) => releaseChangesetId(packageName)).sort();
  const actualIds = status.changesets.map(readChangesetId).sort();
  if (!isDeepStrictEqual(expectedIds, actualIds)) {
    throw new Error(
      `Changesets status contains unexpected input.\nExpected changesets: ${expectedIds.join(', ')}\nActual changesets: ${actualIds.join(', ')}`
    );
  }
};
