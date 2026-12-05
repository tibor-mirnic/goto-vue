import { versionPattern } from './releaseValidation.ts';

const stableVersionName = new RegExp(`^${versionPattern}$`);
const hotfixVersionName = new RegExp(`^(${versionPattern})-hotfix\\.([1-9][0-9]*)$`);

const safeVersionParts = (version: string) => {
  const parts = version.split('.').map(Number);
  return parts.every(Number.isSafeInteger) ? parts : undefined;
};

export const parseHotfixVersion = (version: string) => {
  const match = hotfixVersionName.exec(version);
  if (!match) return undefined;

  const [, targetVersion, counterText] = match;
  const counter = Number(counterText);
  if (!safeVersionParts(targetVersion) || !Number.isSafeInteger(counter)) return undefined;
  return { targetVersion, counter };
};

export const hotfixTargetVersion = (stableVersion: string) => {
  const parts = stableVersionName.test(stableVersion) ? safeVersionParts(stableVersion) : undefined;
  if (!parts) throw new Error(`Invalid stable version ${JSON.stringify(stableVersion)} for a hotfix.`);

  const [major, minor, patch] = parts;
  const nextPatch = patch + 1;
  if (!Number.isSafeInteger(nextPatch)) throw new Error(`Could not increment the patch in ${stableVersion}.`);
  return `${major}.${minor}.${nextPatch}`;
};

export const calculateHotfixVersion = (stableVersion: string, previousVersion?: string) => {
  const targetVersion = hotfixTargetVersion(stableVersion);
  if (previousVersion === undefined) return `${targetVersion}-hotfix.1`;

  const previous = parseHotfixVersion(previousVersion);
  if (!previous) throw new Error(`Invalid previous hotfix version ${JSON.stringify(previousVersion)}.`);
  if (previous.targetVersion !== targetVersion) {
    throw new Error(`Previous hotfix ${previousVersion} does not match the expected patch target ${targetVersion}.`);
  }
  const nextCounter = previous.counter + 1;
  if (!Number.isSafeInteger(nextCounter))
    throw new Error(`Could not increment the hotfix counter in ${previousVersion}.`);
  return `${targetVersion}-hotfix.${nextCounter}`;
};
