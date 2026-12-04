import { parseArgs } from 'node:util';

import { type ReleaseHistory, gitIn, readReleaseHistory } from './release/history.ts';
import { type ReleasePlan, createReleasePlan } from './release/plan.ts';
import { createReleaseCandidate } from './release/preparation.ts';

export { type ReleaseHistory, type ReleasePlan, createReleasePlan, readReleaseHistory };
export { writeReleaseChangesets } from './release/changesets.ts';
export { type CommitImpact, mapReleaseImpact } from './release/impact.ts';
export { prepareReleaseCheckout, versionReleaseCheckout } from './release/preparation.ts';
export { type AppVersionPlan, calculateReleaseVersions } from './release/versions.ts';

const usage =
  'Usage: vpx --silent ci-cd/release.ts [--source-sha <full SHA>] [--onboarding-sha <full SHA>] [--prepare [--source-ref refs/heads/main]]';

const runRelease = async (args: string[]) => {
  let sourceSha: string | undefined;
  let stage: string | undefined;
  let preparing = false;
  try {
    const { values } = parseArgs({
      args,
      options: {
        'source-sha': { type: 'string' },
        'onboarding-sha': { type: 'string' },
        prepare: { type: 'boolean' },
        'source-ref': { type: 'string' },
        help: { type: 'boolean', short: 'h' }
      }
    });
    if (values.help) {
      console.error(usage);
      return;
    }
    if (values['source-ref'] !== undefined && !values.prepare) throw new Error('--source-ref requires --prepare.');

    const cwd = process.cwd();
    sourceSha = values['source-sha'] ?? gitIn(cwd)('rev-parse', '--verify', 'HEAD^{commit}').trim();
    const report = (state: 'Starting' | 'Completed', name: string, packageNames?: readonly string[]) => {
      stage = state === 'Starting' ? name : undefined;
      const apps = packageNames?.length ? ` (${packageNames.join(', ')})` : '';
      console.error(`${state} ${name} for ${sourceSha}${apps}.`);
    };
    const plan = await createReleasePlan({ cwd, sourceSha, onboardingSha: values['onboarding-sha'] }, report);
    preparing = values.prepare ?? false;
    const candidate = preparing
      ? await createReleaseCandidate({ cwd, plan, sourceRef: values['source-ref'] }, report)
      : null;
    process.stdout.write(`${JSON.stringify(candidate ?? plan, null, 2)}\n`);
    let summary = 'No apps to release.';
    if (candidate) summary = 'Local release candidate ready.';
    else if (plan.status === 'release') summary = 'Proposed release ready.';
    const operation = preparing ? 'Release preparation' : 'Release plan';
    console.error(`${operation} complete for ${sourceSha}. ${summary}`);
  } catch (error) {
    const failedStage = stage ? ` during ${stage}` : '';
    const context = sourceSha === undefined ? '' : ` for ${JSON.stringify(sourceSha)}`;
    const message = error instanceof Error ? error.message : String(error);
    console.error(preparing ? message : `Release planning failed${failedStage}${context}. ${message}`);
    process.exitCode = 1;
  }
};

// Run the CLI only on direct execution so imports can use the planner without parsing arguments or printing.
if (import.meta.main) await runRelease(process.argv.slice(2));
