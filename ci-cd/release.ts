import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { type ReleaseHistory, gitIn, readReleaseHistory } from './release/history.ts';
import { inspectTrustedHotfix, readCurrentHotfixOwners, readHotfixContext } from './release/hotfixContext.ts';
import { createCandidateImageManifest } from './release/imageStage.ts';
import { type ReleasePlan, createReleasePlan, selectStableRelease } from './release/plan.ts';
import { createReleaseCandidate, prepareStableRelease } from './release/preparation.ts';
import { publishReleaseWithAliases } from './release/publication.ts';
import { checkStableSourceRef } from './release/stableBranch.ts';

export { type ReleaseHistory, type ReleasePlan, createReleasePlan, readReleaseHistory };
export { type CommitImpact, mapReleaseImpact } from './release/impact.ts';
export { type AppVersionPlan, calculateReleaseVersions } from './release/versions.ts';

const usage = [
  'Usage: vpx --silent ci-cd/release.ts [--source-sha <full SHA>] [--onboarding-sha <full SHA>] [--prepare [--source-ref <full branch ref>]]',
  '       vpx --silent ci-cd/release.ts --images <preparation.json> --source-sha <full SHA> [--source-ref <full branch ref>] [--registry-namespace <host/prefix>] [--receipt-dir <directory>] [--builder <name>]',
  '       vpx --silent ci-cd/release.ts --publish <preparation.json> <verified-images.json> --source-sha <full SHA> [--source-ref <full branch ref>] [--registry-namespace <host/prefix>] [--receipt-dir <directory>]',
  'Image and publication releases require --registry-namespace and --receipt-dir. No-release results require neither.',
  'For explicit hotfixes, pass --hotfix-context <trusted.json>, --source-sha <full SHA> and --source-ref <full branch ref>.',
  'A fresh hotfix publish requires --hotfix-owners <protected.json> under the runner ownership lock.'
].join('\n');

const runRelease = async (args: string[]) => {
  let sourceSha: string | undefined;
  let stage: string | undefined;
  let preparing = false;
  let operation = 'Release planning';
  try {
    const { values, positionals, tokens } = parseArgs({
      args,
      allowPositionals: true,
      tokens: true,
      options: {
        'source-sha': { type: 'string' },
        'onboarding-sha': { type: 'string' },
        prepare: { type: 'boolean' },
        'source-ref': { type: 'string' },
        images: { type: 'string' },
        publish: { type: 'string' },
        'hotfix-context': { type: 'string' },
        'hotfix-owners': { type: 'string' },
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
    const publishing = values.publish !== undefined;
    const processingImages = values.images !== undefined;
    const handoff = values.publish ?? values.images;
    const sourceRef = values['source-ref'];
    const hotfixPath = values['hotfix-context'];
    const ownersPath = values['hotfix-owners'];
    sourceSha = values['source-sha'];
    if (publishing) operation = 'Release publication';
    else if (processingImages) operation = 'Release images';

    const provided = new Map<string, string | undefined>();
    for (const token of tokens) {
      if (token.kind !== 'option') continue;
      if (provided.has(token.name) && provided.get(token.name) !== token.value) {
        throw new Error(`Conflicting values for --${token.name}.`);
      }
      provided.set(token.name, token.value);
    }
    if (Number(publishing) + Number(processingImages) + Number(Boolean(values.prepare)) > 1) {
      throw new Error('--prepare, --images and --publish are mutually exclusive.');
    }
    if (publishing && positionals.length !== 1) throw new Error('--publish requires one verified image manifest.');
    if (!publishing && positionals.length) throw new Error('Unexpected positional argument.');
    if (handoff !== undefined && !sourceSha) {
      throw new Error(`${publishing ? '--publish' : '--images'} requires --source-sha.`);
    }
    if (values['onboarding-sha'] !== undefined && (handoff !== undefined || hotfixPath !== undefined)) {
      throw new Error('--onboarding-sha is only supported for stable planning and preparation.');
    }
    if (sourceRef !== undefined && hotfixPath === undefined) {
      if (!values.prepare && handoff === undefined)
        throw new Error('--source-ref requires --prepare, --images or --publish.');
    }
    if (handoff === undefined && (values['registry-namespace'] !== undefined || values['receipt-dir'] !== undefined)) {
      throw new Error('--registry-namespace and --receipt-dir require --images or --publish.');
    }
    if (values.builder !== undefined && !processingImages) throw new Error('--builder requires --images.');
    if (ownersPath !== undefined && (!publishing || hotfixPath === undefined)) {
      throw new Error('--hotfix-owners requires --publish with --hotfix-context.');
    }

    stage = hotfixPath === undefined ? undefined : 'reading the trusted hotfix context';
    const hotfix = hotfixPath === undefined ? undefined : readHotfixContext(hotfixPath, sourceSha, sourceRef);
    if (hotfix?.candidateSha !== undefined && handoff === undefined) {
      throw new Error('Trusted hotfix candidateSha is only supported for --images and --publish.');
    }
    stage = undefined;
    const cwd = process.cwd();
    if (sourceRef !== undefined && !hotfix) {
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
      const git = gitIn(cwd, env);
      sourceSha ??= git('rev-parse', '--verify', 'HEAD^{commit}').trim();
      checkStableSourceRef(git, sourceSha, sourceRef);
    }
    const report = (state: 'Starting' | 'Completed', name: string, packageNames?: readonly string[]) => {
      stage = state === 'Starting' ? name : undefined;
      const apps = packageNames?.length ? ` (${packageNames.join(', ')})` : '';
      console.error(`${state} ${name} for ${sourceSha}${apps}.`);
    };
    if (handoff !== undefined && sourceSha !== undefined) {
      stage = 'reading the preparation result';
      const preparation = readFileSync(handoff, 'utf8');
      const options = {
        cwd,
        sourceSha,
        registryNamespace: values['registry-namespace'],
        receiptDirectory: values['receipt-dir'],
        hotfix
      };
      if (publishing) {
        stage = 'reading the verified image manifest';
        const manifest = readFileSync(positionals[0], 'utf8');
        const result = await publishReleaseWithAliases(
          preparation,
          manifest,
          {
            ...options,
            readCurrentHotfixOwners: ownersPath === undefined ? undefined : () => readCurrentHotfixOwners(ownersPath)
          },
          report
        );
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        const summary =
          result.status === 'completed' ? 'Git refs and image version aliases verified.' : 'No apps to release.';
        console.error(`${operation} complete for ${sourceSha}. ${summary}`);
        return;
      }
      const result = await createCandidateImageManifest(preparation, { ...options, builder: values.builder }, report);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      const summary = result.status === 'release' ? 'Candidate image digests verified.' : 'No apps to release.';
      console.error(`${operation} complete for ${sourceSha}. ${summary}`);
      return;
    }

    sourceSha ??= gitIn(cwd)('rev-parse', '--verify', 'HEAD^{commit}').trim();
    if (hotfix) {
      report('Starting', 'hotfix plan');
      const { plan } = inspectTrustedHotfix(cwd, hotfix);
      report('Completed', 'hotfix plan', [plan.packageName]);
      preparing = values.prepare ?? false;
      const result = preparing ? await createReleaseCandidate({ cwd, plan, hotfix, sourceRef }, report) : plan;
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      let summary = 'No apps to release.';
      if (plan.status === 'release') summary = preparing ? 'Local release candidate ready.' : 'Proposed hotfix ready.';
      console.error(`${preparing ? 'Hotfix preparation' : 'Hotfix plan'} complete for ${sourceSha}. ${summary}`);
      return;
    }
    const selection = { cwd, sourceSha, onboardingSha: values['onboarding-sha'] };
    let result: Awaited<ReturnType<typeof prepareStableRelease>>;
    if (values.prepare) {
      const stable = await selectStableRelease(selection, report);
      preparing = true;
      result = await prepareStableRelease({ cwd, sourceRef, stable }, report);
    } else {
      result = await createReleasePlan(selection, report);
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    let summary = 'No apps to release.';
    if (result.status === 'release') summary = preparing ? 'Local release candidate ready.' : 'Proposed release ready.';
    console.error(`${preparing ? 'Release preparation' : 'Release plan'} complete for ${sourceSha}. ${summary}`);
  } catch (error) {
    const failedStage = stage ? ` during ${stage}` : '';
    const context = sourceSha === undefined ? '' : ` for ${JSON.stringify(sourceSha)}`;
    const message = error instanceof Error ? error.message : String(error);
    console.error(preparing ? message : `${operation} failed${failedStage}${context}. ${message}`);
    process.exitCode = 1;
  }
};

// Run the CLI only on direct execution so imports can use the planner without parsing arguments or printing.
if (import.meta.main) await runRelease(process.argv.slice(2));
