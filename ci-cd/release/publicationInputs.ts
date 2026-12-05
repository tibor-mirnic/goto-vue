import { isDeepStrictEqual } from 'node:util';

import { readImageHandoff } from './imageHandoff.ts';
import { isImageDigest } from './imageReference.ts';
import { readReceiptDirectory, verifyCandidateTag } from './imageTag.ts';

type Options = Parameters<typeof readImageHandoff>[1] & { receiptDirectory?: string };

export const verifyPublicationInputs = async (preparationJson: string, imageJson: string, options: Options) => {
  const handoff = readImageHandoff(preparationJson, options);
  let manifest: unknown;
  try {
    manifest = JSON.parse(imageJson);
  } catch (error) {
    throw new Error('Invalid release image manifest JSON.', { cause: error });
  }

  if (handoff.status === 'no-release') {
    if (!isDeepStrictEqual(manifest, handoff)) {
      throw new Error('Expected a no-release image manifest for the selected source SHA.');
    }
    return handoff;
  }

  if (typeof manifest !== 'object' || manifest === null || !('images' in manifest) || !Array.isArray(manifest.images)) {
    throw new Error('Expected an ordered release image manifest.');
  }
  const { images: entries, ...metadata } = manifest;
  const { apps, ...release } = handoff;
  const { status, sourceSha, candidateSha, preparationDir, hotfix } = release;
  if (!isDeepStrictEqual(metadata, { status, sourceSha, candidateSha, ...(hotfix && { hotfix }) })) {
    throw new Error(
      'The image manifest must match the preparation result status, source SHA, candidate SHA and hotfix selection.'
    );
  }
  if (entries.length !== apps.length) {
    throw new Error('The image manifest must contain one ordered image for every candidate app.');
  }
  const images = apps.map((app, index) => {
    const entry: unknown = entries[index];
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('digest' in entry) ||
      !isImageDigest(entry.digest) ||
      !isDeepStrictEqual(entry, { ...app, digest: entry.digest })
    ) {
      throw new Error(
        `The ordered image manifest entry for ${app.packageName} must match its candidate image identity and contain a valid digest.`
      );
    }
    return { ...app, digest: entry.digest };
  });

  const receiptDirectory = readReceiptDirectory(options.cwd, preparationDir, options.receiptDirectory);
  for (const { digest: expectedDigest, ...app } of images) {
    const { digest } = await verifyCandidateTag({ candidateSha, ...app }, { receiptDirectory });
    if (digest !== expectedDigest) {
      throw new Error(
        `The verified image ${app.repository}:${app.candidateTag} resolved to ${digest}, expected manifest digest ${expectedDigest}.`
      );
    }
  }
  return { ...release, images };
};
