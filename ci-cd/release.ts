import { parseArgs } from 'node:util';

import { type ReleaseHistory, gitIn, readReleaseHistory } from './release/history.ts';
import { type ReleasePlan, createReleasePlan } from './release/plan.ts';

export { type ReleaseHistory, type ReleasePlan, createReleasePlan, readReleaseHistory };
export { writeReleaseChangesets } from './release/changesets.ts';
export { type CommitImpact, mapReleaseImpact } from './release/impact.ts';
export { prepareReleaseCheckout, versionReleaseCheckout } from './release/preparation.ts';
export { type AppVersionPlan, calculateReleaseVersions } from './release/versions.ts';

const usage = 'Usage: vpx --silent ci-cd/release.ts [--source-sha <full SHA>] [--onboarding-sha <full SHA>]';

const runReleasePlan = async (args: string[]) => {
  let sourceSha: string | undefined;
  let stage: string | undefined;
  try {
    const { values } = parseArgs({
      args,
      options: {
        'source-sha': { type: 'string' },
        'onboarding-sha': { type: 'string' },
        help: { type: 'boolean', short: 'h' }
      }
    });
    if (values.help) {
      console.error(usage);
      return;
    }

    const cwd = process.cwd();
    sourceSha = values['source-sha'] ?? gitIn(cwd)('rev-parse', '--verify', 'HEAD^{commit}').trim();
    const plan = await createReleasePlan(
      { cwd, sourceSha, onboardingSha: values['onboarding-sha'] },
      (state, name, packageNames) => {
        stage = state === 'Starting' ? name : undefined;
        const apps = packageNames?.length ? ` (${packageNames.join(', ')})` : '';
        console.error(`${state} ${name} for ${sourceSha}${apps}.`);
      }
    );
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    const summary = plan.status === 'release' ? 'Proposed release ready.' : 'No apps to release.';
    console.error(`Release plan complete for ${sourceSha}. ${summary}`);
  } catch (error) {
    const failedStage = stage ? ` during ${stage}` : '';
    const context = sourceSha === undefined ? '' : ` for ${JSON.stringify(sourceSha)}`;
    console.error(
      `Release planning failed${failedStage}${context}. ${error instanceof Error ? error.message : String(error)}`
    );
    process.exitCode = 1;
  }
};

// Run the CLI only on direct execution so imports can use the planner without parsing arguments or printing.
if (import.meta.main) await runReleasePlan(process.argv.slice(2));
