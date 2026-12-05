import { readRegularSourceFile } from './gitTree.ts';
import type { Git } from './manifests.ts';
import { defaultStableBranchRef, requireSha } from './releaseValidation.ts';

export { defaultStableBranchRef } from './releaseValidation.ts';
const configPath = '.changeset/config.json';

export const readStableBranchRef = (git: Git, sourceSha: string) => {
  requireSha('source', sourceSha);
  const content = readRegularSourceFile(git, sourceSha, configPath);
  if (content === undefined) return defaultStableBranchRef;

  const location = `${sourceSha}:${configPath}`;
  let config: unknown;
  try {
    config = JSON.parse(content);
  } catch (cause) {
    throw new Error(`Invalid JSON in ${location}.`, { cause });
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new Error(`Expected a Changesets config object at ${location}.`);
  }
  if (!('baseBranch' in config)) return defaultStableBranchRef;
  const { baseBranch } = config;
  if (typeof baseBranch !== 'string' || !baseBranch || baseBranch.startsWith('-')) {
    throw new Error(`Expected a branch name in baseBranch at ${location}.`);
  }
  const ref = baseBranch.startsWith('refs/') ? baseBranch : `refs/heads/${baseBranch}`;
  if (!ref.startsWith('refs/heads/')) throw new Error(`Expected a branch name in baseBranch at ${location}.`);
  try {
    git('check-ref-format', ref);
  } catch (cause) {
    throw new Error(`Invalid baseBranch ${JSON.stringify(baseBranch)} in ${location}.`, { cause });
  }
  return ref;
};

export const checkStableSourceRef = (git: Git, sourceSha: string, sourceRef: string) => {
  const stableRef = readStableBranchRef(git, sourceSha);
  if (sourceRef !== stableRef) {
    throw new Error(`Stable releases require --source-ref ${stableRef}. For a hotfix, provide --hotfix-context.`);
  }
};
