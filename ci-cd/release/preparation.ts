import { realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { checkChangesetDirectory, checkChangesetsStatus } from './changesetStatus.ts';
import { writeReleaseChangesets } from './changesets.ts';
import { gitIn, requireSha } from './history.ts';
import type { ReleasePlan } from './plan.ts';

type Stage = 'release checkout' | 'Changesets status';
type ReportProgress = (state: 'Starting' | 'Completed', stage: Stage, packageNames?: readonly string[]) => void;

const mainRef = 'refs/heads/main';

const checkReleaseCheckout = (git: ReturnType<typeof gitIn>, sourceSha: string, sourceRef?: string) => {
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

  const dirty = git('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none').trimEnd();
  if (dirty) throw new Error(`Release preparation requires a clean checkout.\n${dirty}`);
};

// Successful preparation leaves the verified Changesets input in the existing checkout.
export const prepareReleaseCheckout = async (
  { cwd, plan, sourceRef }: { cwd: string; plan: ReleasePlan; sourceRef?: string },
  report?: ReportProgress
) => {
  if (plan.status === 'no-release') return null;

  const { sourceSha } = plan;
  const apps = plan.apps.filter((app) => app.bump !== null);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const generatedPaths: string[] = [];
  let stage: Stage = 'release checkout';
  try {
    report?.('Starting', stage);
    const git = gitIn(cwd, env);
    const preparationDir = realpathSync(git('rev-parse', '--show-toplevel').replace(/\n$/, ''));
    checkReleaseCheckout(git, sourceSha, sourceRef);
    report?.('Completed', stage);

    stage = 'Changesets status';
    report?.('Starting', stage);
    checkChangesetDirectory(join(preparationDir, '.changeset'), apps);
    writeReleaseChangesets({ plan, preparationDir, onCreate: (path) => generatedPaths.push(path) });
    await checkChangesetsStatus(preparationDir, env, apps);
    report?.(
      'Completed',
      stage,
      apps.map(({ packageName }) => packageName)
    );
    return { preparationDir, sourceSha };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const detail = `Release preparation failed during ${stage} for ${JSON.stringify(sourceSha)}. ${message}`;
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
