import { readFileSync } from 'node:fs';

import { gitIn, requireSha } from './history.ts';
import { type HotfixSelectionOptions, inspectHotfixPlan } from './hotfixPlan.ts';

export type TrustedHotfixContext = HotfixSelectionOptions & { baseTagSha: string; candidateSha?: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type BranchBinding = HotfixSelectionOptions['activeBranches'][number];
const isBranchBinding = (binding: unknown): binding is BranchBinding =>
  isRecord(binding) &&
  typeof binding.packageName === 'string' &&
  typeof binding.targetVersion === 'string' &&
  typeof binding.branchRef === 'string';

export const readCurrentHotfixOwners = (path: string): HotfixSelectionOptions['activeBranches'] => {
  const input: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isRecord(input) || !Array.isArray(input.activeBranches) || !input.activeBranches.every(isBranchBinding)) {
    throw new Error(
      'Current protected hotfix ownership requires activeBranches with packageName, targetVersion and branchRef.'
    );
  }
  return input.activeBranches;
};

export const readHotfixContext = (
  path: string,
  sourceSha: string | undefined,
  branchRef: string | undefined
): TrustedHotfixContext => {
  if (!sourceSha || !branchRef) throw new Error('--hotfix-context requires --source-sha and --source-ref.');
  requireSha('hotfix source', sourceSha);
  const input: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!isRecord(input)) throw new Error('Expected a trusted hotfix context object.');
  const { baseTag, baseTagSha, candidateSha, activeBranches } = input;
  if (typeof baseTag !== 'string' || !baseTag || typeof baseTagSha !== 'string') {
    throw new Error('Trusted hotfix context requires baseTag and baseTagSha.');
  }
  requireSha('hotfix base tag object', baseTagSha);
  if (candidateSha !== undefined) {
    if (typeof candidateSha !== 'string') throw new Error('Trusted hotfix candidateSha must be a full commit SHA.');
    requireSha('hotfix candidate', candidateSha);
  }
  if (!Array.isArray(activeBranches) || !activeBranches.every(isBranchBinding)) {
    throw new Error('Trusted hotfix context requires activeBranches with packageName, targetVersion and branchRef.');
  }
  return { selection: { baseTag, branchRef, sourceSha }, baseTagSha, candidateSha, activeBranches };
};

export const inspectTrustedHotfix = (cwd: string, hotfix: TrustedHotfixContext, git?: ReturnType<typeof gitIn>) => {
  const { selection, activeBranches, candidateSha, baseTagSha } = hotfix;
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const result = inspectHotfixPlan({
    cwd,
    git: git ?? gitIn(cwd, environment),
    selection,
    activeBranches,
    expectedCandidateSha: candidateSha
  });
  if (result.plan.baseTagSha !== baseTagSha) {
    throw new Error(`Hotfix base tag ${selection.baseTag} must match the trusted tag object ${baseTagSha}.`);
  }
  return result;
};
