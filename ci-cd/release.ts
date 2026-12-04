import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { type ReleaseHistory, gitIn, readReleaseHistory } from './release/history.ts';
import { createCandidateImageManifest } from './release/imageStage.ts';
import { type ReleasePlan, createReleasePlan } from './release/plan.ts';
import { createReleaseCandidate } from './release/preparation.ts';

export { type ReleaseHistory, type ReleasePlan, createReleasePlan, readReleaseHistory };
export { writeReleaseChangesets } from './release/changesets.ts';
export { type CommitImpact, mapReleaseImpact } from './release/impact.ts';
export { prepareReleaseCheckout, versionReleaseCheckout } from './release/preparation.ts';
export { type AppVersionPlan, calculateReleaseVersions } from './release/versions.ts';

const usage = [
  'Usage: vpx --silent ci-cd/release.ts [--source-sha <full SHA>] [--onboarding-sha <full SHA>] [--prepare [--source-ref refs/heads/main]]',
  '       vpx --silent ci-cd/release.ts --images <preparation.json> --source-sha <full SHA> [--registry-namespace <host/prefix>] [--receipt-dir <directory>] [--builder <name>]',
  'Image releases require --registry-namespace and --receipt-dir. No-release results require neither.'
].join('\n');

const runRelease = async (args: string[]) => {
  let sourceSha: string | undefined;
  let stage: string | undefined;
  let preparing = false;
  let processingImages = false;
  try {
    const { values } = parseArgs({
      args,
      options: {
        'source-sha': { type: 'string' },
        'onboarding-sha': { type: 'string' },
        prepare: { type: 'boolean' },
        'source-ref': { type: 'string' },
        images: { type: 'string' },
        'registry-namespace': { type: 'string' },
        'receipt-dir': { type: 'string' },
        builder: { type: 'string' },
        help: { type: 'boolean', short: 'h' }
      }
    });
    if (values.help) {
      console.error(usage);
      return;
    }
    const cwd = process.cwd();
    const report = (state: 'Starting' | 'Completed', name: string, packageNames?: readonly string[]) => {
      stage = state === 'Starting' ? name : undefined;
      const apps = packageNames?.length ? ` (${packageNames.join(', ')})` : '';
      console.error(`${state} ${name} for ${sourceSha}${apps}.`);
    };
    if (values.images !== undefined) {
      processingImages = true;
      sourceSha = values['source-sha'];
      if (values.prepare || values['source-ref'] !== undefined || values['onboarding-sha'] !== undefined) {
        throw new Error('--images cannot be combined with --prepare, --source-ref or --onboarding-sha.');
      }
      if (!sourceSha) throw new Error('--images requires --source-sha.');
      stage = 'reading the preparation result';
      const json = readFileSync(values.images, 'utf8');
      const manifest = await createCandidateImageManifest(
        json,
        {
          cwd,
          sourceSha,
          registryNamespace: values['registry-namespace'],
          receiptDirectory: values['receipt-dir'],
          builder: values.builder
        },
        report
      );
      process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
      const summary = manifest.status === 'release' ? 'Candidate image digests verified.' : 'No apps to release.';
      console.error(`Release images complete for ${sourceSha}. ${summary}`);
      return;
    }
    if (values['source-ref'] !== undefined && !values.prepare) throw new Error('--source-ref requires --prepare.');
    if (
      values['registry-namespace'] !== undefined ||
      values['receipt-dir'] !== undefined ||
      values.builder !== undefined
    ) {
      throw new Error('--registry-namespace, --receipt-dir and --builder require --images.');
    }

    sourceSha = values['source-sha'] ?? gitIn(cwd)('rev-parse', '--verify', 'HEAD^{commit}').trim();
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
    const operation = processingImages ? 'Release images' : 'Release planning';
    console.error(preparing ? message : `${operation} failed${failedStage}${context}. ${message}`);
    process.exitCode = 1;
  }
};

// Run the CLI only on direct execution so imports can use the planner without parsing arguments or printing.
if (import.meta.main) await runRelease(process.argv.slice(2));
