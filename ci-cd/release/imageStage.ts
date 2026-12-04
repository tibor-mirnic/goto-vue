import { accessSync, constants, realpathSync, statSync } from 'node:fs';

import { gitIn } from './history.ts';
import { buildImageHandoff, isWithinCandidateCheckout } from './imageBuild.ts';
import { readImageHandoff } from './imageHandoff.ts';
import {
  candidateImageNeedsBuild,
  publishCandidateTag,
  saveCandidateImageReceipt,
  verifyCandidateTag
} from './imageTag.ts';

type Options = Parameters<typeof readImageHandoff>[1] & { receiptDirectory?: string; builder?: string };
type Stage = 'image handoff' | 'candidate image publication' | 'final candidate image verification';
type ReportProgress = (state: 'Starting' | 'Completed', stage: Stage, packageNames?: readonly string[]) => void;

const readReceiptDirectory = (cwd: string, checkout: string, path: string | undefined) => {
  if (!path) throw new Error('Provide a trusted receipt directory with --receipt-dir.');
  const directory = realpathSync.native(path);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  if (isWithinCandidateCheckout(directory, checkout, gitIn(cwd, env))) {
    throw new Error('The receipt directory must be outside the candidate checkout and its Git directories.');
  }
  if (!statSync(directory).isDirectory()) throw new Error(`Expected a receipt directory at ${directory}.`);
  accessSync(directory, constants.R_OK | constants.W_OK | constants.X_OK);
  return directory;
};

export const createCandidateImageManifest = async (json: string, options: Options, report?: ReportProgress) => {
  report?.('Starting', 'image handoff');
  const handoff = readImageHandoff(json, options);
  if (handoff.status === 'no-release') {
    report?.('Completed', 'image handoff');
    return handoff;
  }

  const { status, sourceSha, candidateSha, preparationDir, apps } = handoff;
  const { cwd, builder } = options;
  const receiptDirectory = readReceiptDirectory(cwd, preparationDir, options.receiptDirectory);
  const receiptOptions = { receiptDirectory };
  const names = apps.map(({ packageName }) => packageName);
  report?.('Completed', 'image handoff', names);

  report?.('Starting', 'candidate image publication', names);
  const missingApps = [];
  for (const app of apps) {
    const image = { candidateSha, ...app };
    if (await candidateImageNeedsBuild(image, receiptOptions)) missingApps.push(app);
    else await publishCandidateTag(image, receiptOptions);
  }
  if (missingApps.length) {
    await buildImageHandoff(
      { ...handoff, apps: missingApps },
      {
        cwd,
        builder,
        onBuilt: async (image) => {
          saveCandidateImageReceipt(receiptDirectory, image);
          await publishCandidateTag(image, receiptOptions);
        }
      }
    );
  }
  report?.('Completed', 'candidate image publication', names);

  report?.('Starting', 'final candidate image verification', names);
  const images = [];
  for (const app of apps) {
    const { digest } = await verifyCandidateTag({ candidateSha, ...app }, receiptOptions);
    images.push({ ...app, digest });
  }
  report?.('Completed', 'final candidate image verification', names);
  return { status, sourceSha, candidateSha, images };
};
