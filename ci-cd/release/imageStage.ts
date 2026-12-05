import { buildImageHandoff } from './imageBuild.ts';
import { readImageHandoff } from './imageHandoff.ts';
import {
  candidateImageNeedsBuild,
  publishCandidateTag,
  readReceiptDirectory,
  saveCandidateImageReceipt,
  verifyCandidateTag
} from './imageTag.ts';

type Options = Parameters<typeof readImageHandoff>[1] & { receiptDirectory?: string; builder?: string };
type Stage = 'image handoff' | 'candidate image publication' | 'final candidate image verification';
type ReportProgress = (state: 'Starting' | 'Completed', stage: Stage, packageNames?: readonly string[]) => void;

export const createCandidateImageManifest = async (json: string, options: Options, report?: ReportProgress) => {
  report?.('Starting', 'image handoff');
  const handoff = readImageHandoff(json, options);
  if (handoff.status === 'no-release') {
    report?.('Completed', 'image handoff');
    return handoff;
  }

  const { status, sourceSha, candidateSha, preparationDir, apps, hotfix } = handoff;
  const { cwd, builder } = options;
  const receiptDirectory = readReceiptDirectory(cwd, preparationDir, options.receiptDirectory, { writable: true });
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
  return { status, sourceSha, candidateSha, ...(hotfix && { hotfix }), images };
};
