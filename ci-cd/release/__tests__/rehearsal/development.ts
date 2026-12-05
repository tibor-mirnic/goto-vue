import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { readPublishedRelease } from '../../../deploy/publishedRelease.ts';
import { requireSha } from '../../history.ts';
import { parseHotfixVersion } from '../../hotfixVersions.ts';
import { isImageDigest } from '../../imageReference.ts';
import { packageNamePattern, versionPattern } from '../../manifests.ts';

type CompletedRelease = Extract<ReturnType<typeof readPublishedRelease>, { status: 'completed' }>;
export type PublishedImage = CompletedRelease['images'][number];

type DevelopmentDelivery = {
  publicationPath: string;
  stateDirectory: string;
  accepts: (image: PublishedImage) => boolean;
  deliver: (image: PublishedImage) => Promise<void>;
  saveEvidence: () => void;
};

type Selection = Pick<PublishedImage, 'packageName' | 'version' | 'digest'> & { candidateSha: string };

const stableVersion = new RegExp(`^${versionPattern}$`);
const packageName = new RegExp(`^${packageNamePattern}$`);

const isSelection = (selection: unknown): selection is Selection => {
  if (typeof selection !== 'object' || selection === null) return false;
  const { packageName: app, version, digest, candidateSha } = selection as Record<string, unknown>;
  return (
    typeof app === 'string' &&
    packageName.test(app) &&
    typeof version === 'string' &&
    version.length <= 128 &&
    (stableVersion.test(version) || parseHotfixVersion(version) !== undefined) &&
    isImageDigest(digest) &&
    typeof candidateSha === 'string'
  );
};

const compareVersions = (left: string, right: string) => {
  const leftHotfix = parseHotfixVersion(left);
  const rightHotfix = parseHotfixVersion(right);
  const leftParts = (leftHotfix?.targetVersion ?? left).split('.').map(BigInt);
  const rightParts = (rightHotfix?.targetVersion ?? right).split('.').map(BigInt);
  for (const [index, part] of leftParts.entries()) {
    if (part < rightParts[index]) return -1;
    if (part > rightParts[index]) return 1;
  }
  // Stable releases sort above every hotfix targeting the same numeric version.
  const leftCounter = leftHotfix?.counter ?? Infinity;
  const rightCounter = rightHotfix?.counter ?? Infinity;
  if (leftCounter < rightCounter) return -1;
  if (leftCounter > rightCounter) return 1;
  return 0;
};

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

export const initializeDevelopmentState = (stateDirectory: string) => {
  mkdirSync(stateDirectory, { mode: 0o700 });
  writeFileSync(join(stateDirectory, 'selection.json'), '[]\n', { flag: 'wx', mode: 0o600 });
};

const readSelections = (path: string) => {
  let stored: unknown;
  try {
    stored = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      throw new Error('Missing protected development release selections.', { cause: error });
    }
    throw error;
  }
  if (!Array.isArray(stored) || !stored.every(isSelection)) {
    throw new Error('Invalid protected development release selections.');
  }
  for (const { candidateSha } of stored) requireSha('protected development selection', candidateSha);
  const selections = new Map(stored.map((selection) => [selection.packageName, selection]));
  if (selections.size !== stored.length) throw new Error('Duplicate protected development release selections.');
  return selections;
};

export const runDevelopmentDelivery = async ({
  publicationPath,
  stateDirectory,
  accepts,
  deliver,
  saveEvidence
}: DevelopmentDelivery) => {
  const release = readPublishedRelease(publicationPath);
  const verified: string[] = [];
  const superseded: string[] = [];
  if (release.status === 'no-release') return { status: 'no-release' as const, verified, superseded };
  for (const image of release.images) {
    if (!accepts(image)) throw new Error(`No development target mapping for ${image.packageName}.`);
  }
  const lock = join(stateDirectory, 'lock');
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) === 'EEXIST') throw new Error('The development environment is locked.', { cause: error });
    throw error;
  }
  try {
    const path = join(stateDirectory, 'selection.json');
    const selections = readSelections(path);
    const eligible: PublishedImage[] = [];
    let changed = false;
    for (const image of release.images) {
      const { packageName, version, digest } = image;
      const { candidateSha } = release;
      const selected = selections.get(packageName);
      const order = selected ? compareVersions(version, selected.version) : 1;
      if (order < 0) {
        superseded.push(packageName);
        continue;
      }
      if (selected && order === 0 && (candidateSha !== selected.candidateSha || digest !== selected.digest)) {
        throw new Error(`Conflicting development release for ${packageName} at ${version}.`);
      }
      if (order > 0) {
        selections.set(packageName, { packageName, version, digest, candidateSha });
        changed = true;
      }
      eligible.push(image);
    }

    if (changed) {
      const staged = join(lock, 'selection.json');
      writeFileSync(staged, `${JSON.stringify([...selections.values()], null, 2)}\n`, { mode: 0o600 });
      renameSync(staged, path);
    }
    for (const image of eligible) {
      await deliver(image);
      verified.push(image.packageName);
    }
    if (superseded.length === 0) {
      saveEvidence();
      return { status: 'verified' as const, verified, superseded };
    }
    return {
      status: verified.length === 0 ? ('superseded' as const) : ('partially-superseded' as const),
      verified,
      superseded
    };
  } finally {
    rmSync(lock, { recursive: true });
  }
};
