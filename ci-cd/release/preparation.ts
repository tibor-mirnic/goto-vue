import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { checkChangelogFile } from './candidateChangelogs.ts';
import { commitCandidate } from './candidateCommit.ts';
import { checkCandidateTree, readCandidateApps } from './candidateTree.ts';
import { checkChangesetDirectory, checkChangesetsStatus } from './changesetStatus.ts';
import { writeReleaseChangesets } from './changesets.ts';
import { gitIn, requireSha } from './history.ts';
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
type Options = { cwd: string; plan: ReleasePlan; sourceRef?: string };
type Mode = 'changesets' | 'version' | 'commit';

const mainRef = 'refs/heads/main';

const checkReleaseSource = (git: ReturnType<typeof gitIn>, sourceSha: string, sourceRef?: string) => {
  requireSha('source', sourceSha);
  const head = git('rev-parse', '--verify', 'HEAD^{commit}').trim();
  if (head !== sourceSha) throw new Error(`Checkout HEAD ${head} does not match planned source ${sourceSha}.`);

  if (sourceRef !== undefined && sourceRef !== mainRef) {
    throw new Error(`Release preparation requires main. Received source ref ${JSON.stringify(sourceRef)}.`);
  }
  const headRef = git('rev-parse', '--symbolic-full-name', '--verify', 'HEAD').trim();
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
  const config: { commit?: unknown } = JSON.parse(readFileSync(join(cwd, '.changeset/config.json'), 'utf8'));
  if (config.commit !== undefined && config.commit !== false) {
    throw new Error('Set commit to false in .changeset/config.json before versioning.');
  }
};

const readLockfile = (cwd: string) => {
  const path = join(cwd, 'pnpm-lock.yaml');
  return existsSync(path) ? readFileSync(path) : undefined;
};

const prepareCheckout = async ({ cwd, plan, sourceRef }: Options, mode: Mode, report?: ReportProgress) => {
  if (plan.status === 'no-release') return null;

  const { sourceSha } = plan;
  const apps = plan.apps.filter((app) => app.bump !== null);
  const packageNames = apps.map(({ packageName }) => packageName);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const generatedPaths: string[] = [];
  let stage: Stage = 'release checkout';
  let versioningStarted = false;
  try {
    report?.('Starting', stage);
    const preparationDir = realpathSync(gitIn(cwd, env)('rev-parse', '--show-toplevel').replace(/\n$/, ''));
    const git = gitIn(preparationDir, env);
    checkReleaseSource(git, sourceSha, sourceRef);
    const dirty = git('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none').trimEnd();
    if (dirty) throw new Error(`Release preparation requires a clean checkout.\n${dirty}`);
    report?.('Completed', stage);

    stage = 'Changesets status';
    report?.('Starting', stage);
    checkChangesetDirectory(join(preparationDir, '.changeset'), apps);
    writeReleaseChangesets({ plan, preparationDir, onCreate: (path) => generatedPaths.push(path) });
    if (generatedPaths.length !== apps.length) {
      throw new Error('Generated Changesets inputs appeared concurrently in the release checkout.');
    }
    await checkChangesetsStatus(preparationDir, env, apps);
    report?.('Completed', stage, packageNames);
    if (mode !== 'changesets') {
      stage = 'Changesets version';
      report?.('Starting', stage, packageNames);
      checkReleaseSource(git, sourceSha, sourceRef);
      checkVersionConfig(preparationDir);
      requireReleaseTool(preparationDir, 'Vite+ formatter');
      const candidateApps = readCandidateApps(preparationDir, git, sourceSha, apps);
      const changelogs = candidateApps.map(({ changelogPath }) => changelogPath);
      const lockfile = readLockfile(preparationDir);
      versioningStarted = true;
      await runReleaseTool(preparationDir, env, 'Changesets CLI', ['version']);
      report?.('Completed', stage, packageNames);

      stage = 'changelog formatting';
      report?.('Starting', stage, packageNames);
      for (const path of changelogs) checkChangelogFile(preparationDir, path, true);
      await runReleaseTool(preparationDir, env, 'Vite+ formatter', ['fmt', '--write', '--', ...changelogs]);
      report?.('Completed', stage, packageNames);

      stage = 'candidate verification';
      report?.('Starting', stage, packageNames);
      checkReleaseSource(git, sourceSha, sourceRef);
      if (!isDeepStrictEqual(lockfile, readLockfile(preparationDir))) {
        throw new Error('pnpm-lock.yaml must remain byte-for-byte unchanged.');
      }
      const files = await checkCandidateTree(preparationDir, env, sourceSha, candidateApps, generatedPaths);
      report?.('Completed', stage, packageNames);

      if (mode === 'commit') {
        stage = 'candidate commit';
        report?.('Starting', stage, packageNames);
        const headRef = checkReleaseSource(git, sourceSha, sourceRef);
        const candidate = commitCandidate({ preparationDir, env, plan, candidateApps, files, headRef });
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

// Successful preparation leaves the verified Changesets input in the existing checkout.
export const prepareReleaseCheckout = (options: Options, report?: ReportProgress) =>
  prepareCheckout(options, 'changesets', report);

export const versionReleaseCheckout = (options: Options, report?: ReportProgress) =>
  prepareCheckout(options, 'version', report);

export const createReleaseCandidate = (options: Options, report?: ReportProgress) =>
  prepareCheckout(options, 'commit', report);
