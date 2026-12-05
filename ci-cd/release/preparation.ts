import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { checkChangelogFile } from './candidateChangelogs.ts';
import { commitCandidate, readCheckoutRef } from './candidateCommit.ts';
import { checkCandidateTree, readCandidateApps } from './candidateTree.ts';
import { checkChangesetDirectory, checkChangesetsStatus } from './changesetStatus.ts';
import { writeReleaseChangesets } from './changesets.ts';
import { formatReleaseCommit } from './evidence.ts';
import { gitIn, requireSha } from './history.ts';
import {
  type HotfixSelectionOptions,
  type HotfixVersionPlan,
  inspectHotfixPlan,
  readHotfixBranchTip
} from './hotfixPlan.ts';
import type { ReleasePlan } from './plan.ts';
import { requireReleaseTool, runReleaseTool } from './releaseTools.ts';

type Stage =
  | 'release checkout'
  | 'Changesets status'
  | 'Changesets version'
  | 'changelog formatting'
  | 'candidate verification'
  | 'candidate commit';
type ReportProgress = (state: 'Starting' | 'Completed', stage: Stage, packageNames?: readonly string[]) => void;
type Options = { cwd: string; sourceRef?: string } & (
  | { plan: ReleasePlan; hotfix?: undefined }
  | { plan: HotfixVersionPlan; hotfix: HotfixSelectionOptions }
);
type Mode = 'changesets' | 'version' | 'commit';

const mainRef = 'refs/heads/main';
const configPath = '.changeset/config.json';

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

  if (sourceRef !== undefined && sourceRef !== mainRef) {
    throw new Error(`Release preparation requires main. Received source ref ${JSON.stringify(sourceRef)}.`);
  }
  if (headRef === 'HEAD' && sourceRef === undefined) {
    throw new Error('Release preparation requires main. A detached main checkout needs sourceRef "refs/heads/main".');
  }
  if (headRef !== 'HEAD' && headRef !== mainRef) {
    throw new Error(`Release preparation requires main. Checkout is attached to ${headRef}.`);
  }
  if (git('for-each-ref', '--format=%(refname) %(objectname)', mainRef).trim() !== `${mainRef} ${sourceSha}`) {
    throw new Error('The initial checkout must provide a local main branch at the planned SHA for Changesets status.');
  }
  if (
    git('-c', 'core.warnAmbiguousRefs=true', 'rev-parse', '--symbolic-full-name', '--verify', 'main').trim() !== mainRef
  ) {
    throw new Error('Changesets status requires an unambiguous local main branch.');
  }
  return headRef;
};

const checkVersionConfig = (cwd: string) => {
  const config: { commit?: unknown } = JSON.parse(readFileSync(join(cwd, configPath), 'utf8'));
  if (config.commit !== undefined && config.commit !== false) {
    throw new Error('Set commit to false in .changeset/config.json before versioning.');
  }
};

const withHotfixConfig = async <Result>(
  cwd: string,
  git: ReturnType<typeof gitIn>,
  sourceSha: string,
  run: () => Promise<Result>
) => {
  const path = join(cwd, configPath);
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (
    !file?.isFile() ||
    git('hash-object', '--no-filters', '--', configPath).trim() !==
      git('rev-parse', `${sourceSha}:${configPath}`).trim()
  ) {
    throw new Error(`${configPath} must be a regular file with its original source contents.`);
  }
  const original = readFileSync(path);
  const config = JSON.parse(original.toString('utf8'));
  // Use the pinned source for status without filtering out the generated input.
  const temporary = Buffer.from(
    JSON.stringify({ ...config, baseBranch: sourceSha, snapshot: { ...config.snapshot, useCalculatedVersion: true } })
  );
  const replaceConfig = (expected: Buffer, content: Buffer) => {
    const directory = mkdtempSync(join(dirname(path), '.release-config-'));
    try {
      const replacement = join(directory, 'config.json');
      writeFileSync(replacement, content, { mode: file.mode });
      chmodSync(replacement, file.mode);
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || !readFileSync(path).equals(expected)) {
        throw new Error(`${configPath} changed during release preparation. Inspect it before retrying.`);
      }
      renameSync(replacement, path);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  replaceConfig(original, temporary);
  try {
    return await run();
  } finally {
    replaceConfig(temporary, original);
  }
};

const readLockfile = (cwd: string) => {
  const path = join(cwd, 'pnpm-lock.yaml');
  return existsSync(path) ? readFileSync(path) : undefined;
};

const prepareCheckout = async (
  { cwd, plan: input, sourceRef, hotfix }: Options,
  mode: Mode,
  report?: ReportProgress
) => {
  if (!hotfix && input.status === 'no-release' && 'apps' in input) return null;

  const { sourceSha } = input;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const generatedPaths: string[] = [];
  let stage: Stage = 'release checkout';
  let versioningStarted = false;
  try {
    report?.('Starting', stage);
    const preparationDir = realpathSync(gitIn(cwd, env)('rev-parse', '--show-toplevel').replace(/\n$/, ''));
    const git = gitIn(preparationDir, env);
    const verified =
      hotfix &&
      inspectHotfixPlan({
        cwd: preparationDir,
        git,
        selection: hotfix.selection,
        activeBranches: hotfix.activeBranches
      });
    let plan: ReleasePlan;
    if (verified) {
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
      const apps = [verified.app];
      plan = { status: 'release', sourceSha, apps, ...formatReleaseCommit(apps), gitTags: [verified.plan.gitTag] };
    } else {
      if (!('apps' in input)) throw new Error('Hotfix preparation requires the trusted selection and active branches.');
      plan = input;
    }
    if (plan.status === 'no-release') return null;
    const selected = verified?.plan.status === 'release' ? verified.plan : undefined;
    const checkSource = () => checkReleaseSource(git, sourceSha, sourceRef, selected);
    const apps = plan.apps.filter((app) => app.bump !== null);
    const packageNames = apps.map(({ packageName }) => packageName);
    checkSource();
    const dirty = git('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none').trimEnd();
    if (dirty) throw new Error(`Release preparation requires a clean checkout.\n${dirty}`);
    report?.('Completed', stage);

    stage = 'Changesets status';
    report?.('Starting', stage);
    if (selected) checkSource();
    checkChangesetDirectory(join(preparationDir, '.changeset'), apps);
    writeReleaseChangesets({ plan, preparationDir, onCreate: (path) => generatedPaths.push(path) });
    if (generatedPaths.length !== apps.length) {
      throw new Error('Generated Changesets inputs appeared concurrently in the release checkout.');
    }
    if (selected) {
      // Status reports the calculated patch. Versioning attaches the verified hotfix suffix.
      const patch = apps.map((app) => ({ ...app, proposedVersion: selected.targetVersion }));
      await withHotfixConfig(preparationDir, git, sourceSha, () => checkChangesetsStatus(preparationDir, env, patch));
    } else {
      await checkChangesetsStatus(preparationDir, env, apps);
    }
    report?.('Completed', stage, packageNames);
    if (mode !== 'changesets') {
      stage = 'Changesets version';
      report?.('Starting', stage, packageNames);
      checkSource();
      checkVersionConfig(preparationDir);
      requireReleaseTool(preparationDir, 'Vite+ formatter');
      const manifestOptions = { requireStableVersion: !selected };
      const candidateApps = readCandidateApps(preparationDir, git, sourceSha, apps, manifestOptions);
      const changelogs = candidateApps.map(({ changelogPath }) => changelogPath);
      const lockfile = readLockfile(preparationDir);
      versioningStarted = true;
      if (selected) {
        const suffix = selected.version.slice(selected.targetVersion.length + 1);
        await withHotfixConfig(preparationDir, git, sourceSha, () =>
          runReleaseTool(preparationDir, env, 'Changesets CLI', [
            'version',
            '--snapshot',
            suffix,
            '--snapshot-prerelease-template',
            '{tag}'
          ])
        );
      } else {
        await runReleaseTool(preparationDir, env, 'Changesets CLI', ['version']);
      }
      report?.('Completed', stage, packageNames);

      stage = 'changelog formatting';
      report?.('Starting', stage, packageNames);
      for (const path of changelogs) checkChangelogFile(preparationDir, path, true);
      await runReleaseTool(preparationDir, env, 'Vite+ formatter', ['fmt', '--write', '--', ...changelogs]);
      report?.('Completed', stage, packageNames);

      stage = 'candidate verification';
      report?.('Starting', stage, packageNames);
      checkSource();
      if (!isDeepStrictEqual(lockfile, readLockfile(preparationDir))) {
        throw new Error('pnpm-lock.yaml must remain byte-for-byte unchanged.');
      }
      const files = await checkCandidateTree(
        preparationDir,
        env,
        sourceSha,
        candidateApps,
        generatedPaths,
        manifestOptions
      );
      report?.('Completed', stage, packageNames);

      if (mode === 'commit') {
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
      }
    }
    return { preparationDir, sourceSha };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const recovery = versioningStarted
      ? '\nInspect the checkout for partial versioning output before retrying from a clean source.'
      : '';
    const detail = `Release preparation failed during ${stage} for ${JSON.stringify(sourceSha)}. ${message}${recovery}`;
    const cleanupErrors: unknown[] = [];
    for (const path of generatedPaths) {
      try {
        rmSync(path, { force: true });
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], `${detail}\nCould not remove generated Changesets input.`);
    }
    throw new Error(detail, { cause: error });
  }
};

const prepareVersioning = async (options: Options, mode: Exclude<Mode, 'commit'>, report?: ReportProgress) => {
  const result = await prepareCheckout(options, mode, report);
  if (!result || result.status === 'no-release') return null;
  const { preparationDir, sourceSha } = result;
  return { preparationDir, sourceSha };
};

// Successful preparation leaves the verified Changesets input in the existing checkout.
export const prepareReleaseCheckout = (options: Options, report?: ReportProgress) =>
  prepareVersioning(options, 'changesets', report);

export const versionReleaseCheckout = (options: Options, report?: ReportProgress) =>
  prepareVersioning(options, 'version', report);

export const createReleaseCandidate = (options: Options, report?: ReportProgress) =>
  prepareCheckout(options, 'commit', report);
