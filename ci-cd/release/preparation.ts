import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { readCandidateChangelog } from './candidateChangelogs.ts';
import { commitCandidate, readCheckoutRef } from './candidateCommit.ts';
import { checkCandidateTree, readCandidateApps } from './candidateTree.ts';
import { applyCandidateChangesets, assembleCandidateChangesets, checkChangesetDirectory } from './changesets.ts';
import { formatReleaseCommit } from './evidence.ts';
import { gitIn, requireSha } from './history.ts';
import {
  type HotfixSelectionOptions,
  type HotfixVersionPlan,
  inspectHotfixPlan,
  readHotfixBranchTip
} from './hotfixPlan.ts';
import { createManifestReader } from './manifests.ts';
import { type ReleasePlan, type StableReleaseSelection, previewStableRelease, projectStableRelease } from './plan.ts';
import { formatReleaseFiles, requireFormatter } from './releaseTools.ts';
import { checkStableSourceRef, readStableBranchRef } from './stableBranch.ts';
import { type AppReleaseIntent, type ChangesetInput, createChangesetInput } from './versions.ts';

type Stage =
  | 'release checkout'
  | 'Changesets version'
  | 'changelog formatting'
  | 'candidate verification'
  | 'candidate commit';
type ReportProgress = (state: 'Starting' | 'Completed', stage: Stage, packageNames?: readonly string[]) => void;
type CheckoutOptions = { cwd: string; sourceRef?: string };
type StableOptions = CheckoutOptions & { stable: StableReleaseSelection; plan?: undefined; hotfix?: undefined };
type HotfixOptions = CheckoutOptions & { stable?: undefined; plan: HotfixVersionPlan; hotfix: HotfixSelectionOptions };

const checkReleaseSource = (
  git: ReturnType<typeof gitIn>,
  sourceSha: string,
  sourceRef?: string,
  hotfix?: HotfixVersionPlan
) => {
  requireSha('source', sourceSha);
  const head = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
  if (head !== sourceSha) throw new Error(`Checkout HEAD ${head} does not match planned source ${sourceSha}.`);

  const headRef = readCheckoutRef(git);
  if (hotfix) {
    const { branchRef, baseTag, baseTagSha } = hotfix;
    if ((sourceRef !== undefined && sourceRef !== branchRef) || (headRef !== 'HEAD' && headRef !== branchRef)) {
      throw new Error(`Hotfix preparation requires the selected source ref ${branchRef}. Checkout is at ${headRef}.`);
    }
    if (readHotfixBranchTip(git, branchRef) !== sourceSha) {
      throw new Error(`Hotfix branch ${branchRef} must stay at the selected source ${sourceSha}.`);
    }
    const tagRef = `refs/tags/${baseTag}`;
    const refs = git('for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', tagRef).split('\n');
    if (!refs.includes(`${tagRef}\0${baseTagSha}\0`)) {
      throw new Error(`Hotfix base tag ${baseTag} no longer matches its verified object ${baseTagSha}.`);
    }
    return headRef;
  }

  const branchRef = readStableBranchRef(git, sourceSha);
  const branch = branchRef.slice('refs/heads/'.length);
  if (sourceRef !== undefined && sourceRef !== branchRef) {
    throw new Error(
      `Release preparation requires ${branch}. Expected ${branchRef}. Received source ref ${JSON.stringify(sourceRef)}.`
    );
  }
  if (headRef === 'HEAD' && sourceRef === undefined) {
    throw new Error(
      `Release preparation requires ${branch}. A detached ${branch} checkout needs sourceRef "${branchRef}".`
    );
  }
  if (headRef !== 'HEAD' && headRef !== branchRef) {
    throw new Error(`Release preparation requires ${branch}. Checkout is attached to ${headRef}.`);
  }
  const refs = git('for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', branchRef).split('\n');
  if (!refs.includes(`${branchRef}\0${sourceSha}\0`)) {
    throw new Error(`The initial checkout must provide a local ${branch} branch at the planned SHA.`);
  }
  return headRef;
};

const readLockfile = (cwd: string) => {
  const path = join(cwd, 'pnpm-lock.yaml');
  return existsSync(path) ? readFileSync(path) : undefined;
};

const prepareCandidate = async (options: StableOptions | HotfixOptions, report?: ReportProgress) => {
  const { cwd, plan: input, sourceRef, hotfix, stable } = options;
  const { sourceSha } = stable ? stable.history : options.plan;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  let stage: Stage = 'release checkout';
  let versioningStarted = false;
  try {
    report?.('Starting', stage);
    const preparationDir = realpathSync(gitIn(cwd, env)('rev-parse', '--show-toplevel').replace(/\n$/, ''));
    const git = gitIn(preparationDir, env);
    let apps: readonly AppReleaseIntent[];
    let inputs: ChangesetInput[];
    let selected: Extract<HotfixVersionPlan, { status: 'release' }> | undefined;
    if (stable) {
      apps = stable.changes;
      inputs = stable.changes.map(({ changeset }) => changeset);
    } else {
      const verified = inspectHotfixPlan({
        cwd: preparationDir,
        git,
        selection: hotfix.selection,
        activeBranches: hotfix.activeBranches
      });
      if (!isDeepStrictEqual(input, verified.plan)) {
        throw new Error('The hotfix plan must match the verified app, base, branch, source and allocated version.');
      }
      if (verified.plan.status === 'no-release') {
        checkReleaseSource(git, sourceSha, sourceRef, verified.plan);
        report?.('Completed', stage);
        return {
          status: 'no-release' as const,
          hotfix: verified.plan,
          sourceSha,
          apps: [],
          gitTags: [],
          releaseCommitSubject: null,
          releaseCommitMessage: null
        };
      }
      if (!verified.app) throw new Error('Expected a new hotfix plan with a selected app.');
      selected = verified.plan;
      apps = [verified.app];
      inputs = [createChangesetInput(sourceSha, verified.app, selected.version)];
    }
    const checkSource = () => checkReleaseSource(git, sourceSha, sourceRef, selected);
    const packageNames = apps.map(({ packageName }) => packageName);
    checkSource();
    const dirty = git('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none').trimEnd();
    if (dirty) throw new Error(`Release preparation requires a clean checkout.\n${dirty}`);
    report?.('Completed', stage);

    stage = 'Changesets version';
    report?.('Starting', stage, packageNames);
    checkSource();
    const manifestOptions = { requireStableVersion: !selected };
    const manifests = createManifestReader(git, manifestOptions)(sourceSha);
    const { application, apps: released } = await assembleCandidateChangesets(
      preparationDir,
      git,
      sourceSha,
      manifests,
      apps,
      inputs,
      selected
    );
    const candidateApps = readCandidateApps(preparationDir, git, sourceSha, released, manifests);
    const plan: ReleasePlan = stable
      ? projectStableRelease(stable.history, released)
      : { status: 'release', sourceSha, apps: released, ...formatReleaseCommit(released), gitTags: [selected!.gitTag] };
    if (plan.status !== 'release') throw new Error('Expected a release plan for candidate preparation.');
    requireFormatter(preparationDir);
    const changelogs = candidateApps.map(({ changelogPath }) => changelogPath);
    const lockfile = readLockfile(preparationDir);
    checkSource();
    versioningStarted = true;
    await applyCandidateChangesets(preparationDir, env, application);
    const renderedChangelogs = changelogs.map((path) => [path, readCandidateChangelog(preparationDir, path)] as const);
    report?.('Completed', stage, packageNames);

    stage = 'changelog formatting';
    report?.('Starting', stage, packageNames);
    for (const [path, rendered] of renderedChangelogs) {
      if (!readCandidateChangelog(preparationDir, path).equals(rendered)) {
        throw new Error(`${path} changed before changelog formatting.`);
      }
    }
    await formatReleaseFiles(preparationDir, env, ['--write', '--', ...changelogs]);
    const formattedApps = candidateApps.map((app) => ({
      ...app,
      formattedChangelog: readCandidateChangelog(preparationDir, app.changelogPath)
    }));
    report?.('Completed', stage, packageNames);

    stage = 'candidate verification';
    report?.('Starting', stage, packageNames);
    checkSource();
    await checkChangesetDirectory(preparationDir);
    if (!isDeepStrictEqual(lockfile, readLockfile(preparationDir))) {
      throw new Error('pnpm-lock.yaml must remain byte-for-byte unchanged.');
    }
    const files = await checkCandidateTree(preparationDir, env, sourceSha, formattedApps, manifestOptions);
    report?.('Completed', stage, packageNames);

    stage = 'candidate commit';
    report?.('Starting', stage, packageNames);
    const candidate = commitCandidate({
      preparationDir,
      env,
      plan,
      candidateApps,
      files,
      checkSource,
      hotfix: selected
    });
    report?.('Completed', stage, packageNames);
    return candidate;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const recovery = versioningStarted
      ? '\nInspect the checkout for partial versioning output before retrying from a clean source.'
      : '';
    const detail = `Release preparation failed during ${stage} for ${JSON.stringify(sourceSha)}. ${message}${recovery}`;
    throw new Error(detail, { cause: error });
  }
};

export const createReleaseCandidate = (options: HotfixOptions, report?: ReportProgress) =>
  prepareCandidate(options, report);

export const prepareStableRelease = async (options: StableOptions, report?: ReportProgress) => {
  if (options.stable.changes.length) return prepareCandidate(options, report);
  const { cwd, stable, sourceRef } = options;
  if (sourceRef !== undefined) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
    checkStableSourceRef(gitIn(cwd, env), stable.history.sourceSha, sourceRef);
  }
  return previewStableRelease(cwd, stable);
};
