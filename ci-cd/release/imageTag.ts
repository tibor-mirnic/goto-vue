import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { gitIn } from './history.ts';
import { type CandidateImageBuild, isWithinCandidateCheckout } from './imageBuild.ts';
import { isImageDigest } from './imageReference.ts';
import { type CandidateTagRegistry, candidateTagRegistry } from './imageRegistry.ts';

type CandidateImage = Omit<CandidateImageBuild, 'digest'>;

type Options = { receiptDirectory: string; registry?: CandidateTagRegistry };

const imageReference = ({ repository, candidateTag }: CandidateImage) => `${repository}:${candidateTag}`;

const receiptPath = (directory: string, image: CandidateImage) =>
  join(directory, `${createHash('sha256').update(imageReference(image)).digest('hex')}.json`);

const hasCode = (error: unknown, code: string) => error instanceof Error && 'code' in error && error.code === code;

const imageIdentity = ({
  candidateSha,
  packageName,
  directory,
  version,
  repository,
  candidateTag
}: CandidateImage) => ({
  candidateSha,
  packageName,
  directory,
  version,
  repository,
  candidateTag
});

const readReceipt = (directory: string, image: CandidateImage): CandidateImageBuild | undefined => {
  let contents;
  try {
    contents = readFileSync(receiptPath(directory, image), 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
  const receipt: unknown = JSON.parse(contents);
  if (typeof receipt !== 'object' || receipt === null || !('digest' in receipt) || !isImageDigest(receipt.digest)) {
    throw new Error('The retained build receipt has an invalid digest.');
  }
  const expected = { ...imageIdentity(image), digest: receipt.digest };
  if (!isDeepStrictEqual(receipt, expected)) {
    throw new Error('The retained build receipt does not match the planned candidate image.');
  }
  return expected;
};

export const readReceiptDirectory = (
  cwd: string,
  checkout: string,
  path: string | undefined,
  { writable = false } = {}
) => {
  if (!path) throw new Error('Provide a trusted receipt directory with --receipt-dir.');
  const directory = realpathSync.native(path);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  if (isWithinCandidateCheckout(directory, checkout, gitIn(cwd, env))) {
    throw new Error('The receipt directory must be outside the candidate checkout and its Git directories.');
  }
  if (!statSync(directory).isDirectory()) throw new Error(`Expected a receipt directory at ${directory}.`);
  accessSync(directory, constants.R_OK | constants.X_OK | (writable ? constants.W_OK : 0));
  return directory;
};

// Use an existing, trusted directory outside Git that the runner retains across attempts.
// Call this with Buildx output in onBuilt, before attempting to publish its tag.
export const saveCandidateImageReceipt = (directory: string, image: CandidateImageBuild) => {
  const path = receiptPath(directory, image);
  const temporary = `${path}.${randomUUID()}.tmp`;
  const receipt = { ...imageIdentity(image), digest: image.digest };
  try {
    if (!isImageDigest(receipt.digest)) throw new Error('Expected a top-level image digest from the build.');
    const file = openSync(temporary, 'wx', 0o600);
    try {
      try {
        writeFileSync(file, `${JSON.stringify(receipt)}\n`);
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      // Linking publishes the complete receipt without replacing any existing build evidence.
      linkSync(temporary, path);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      if (!isDeepStrictEqual(readReceipt(directory, image), receipt)) {
        throw new Error('The build digest conflicts with the retained build receipt.');
      }
    } finally {
      rmSync(temporary, { force: true });
    }
    const handle = openSync(directory, 'r');
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  } catch (error) {
    throw new Error(`Could not save the build receipt for ${imageReference(image)}. ${String(error)}`, {
      cause: error
    });
  }
};

export const candidateImageNeedsBuild = async (
  image: CandidateImage,
  { receiptDirectory, registry = candidateTagRegistry }: Options
) => {
  try {
    if (readReceipt(receiptDirectory, image)) return false;
    if ((await registry.resolve(image.repository, image.candidateTag)) !== undefined) {
      throw new Error('The existing tag has no trusted build receipt.');
    }
    return true;
  } catch (error) {
    throw new Error(`Could not check build progress for ${imageReference(image)}. ${String(error)}`, { cause: error });
  }
};

export const verifyCandidateTag = async (
  image: CandidateImage,
  { receiptDirectory, registry = candidateTagRegistry }: Options
) => {
  try {
    const receipt = readReceipt(receiptDirectory, image);
    if (!receipt) throw new Error('No trusted build receipt is available.');
    const resolved = await registry.resolve(image.repository, image.candidateTag);
    if (resolved === undefined) throw new Error('The candidate tag is absent.');
    if (resolved !== receipt.digest) {
      throw new Error(`Verification resolved digest ${resolved}, expected ${receipt.digest}.`);
    }
    return receipt;
  } catch (error) {
    throw new Error(`Could not verify candidate image ${imageReference(image)}. ${String(error)}`, { cause: error });
  }
};

// The caller must serialize authorized writers for this tag or use registry-enforced immutable tags.
export const publishCandidateTag = async (
  image: CandidateImage,
  { receiptDirectory, registry = candidateTagRegistry }: Options
) => {
  const { repository, candidateTag } = image;
  try {
    const observed = await registry.resolve(repository, candidateTag);
    const receipt = readReceipt(receiptDirectory, image);
    if (!receipt) throw new Error('No trusted build receipt is available.');
    const { digest } = receipt;
    if (observed !== undefined) {
      if (observed !== digest)
        throw new Error(`The existing tag digest ${observed} conflicts with build digest ${digest}.`);
      return receipt;
    }

    let writeError: Error | undefined;
    try {
      await registry.publish(repository, candidateTag, digest);
    } catch (error) {
      writeError = error instanceof Error ? error : new Error('The registry write failed.', { cause: error });
    }

    try {
      const resolved = await registry.resolve(repository, candidateTag);
      if (resolved === undefined) throw new Error('The tag is still absent after publication.');
      if (resolved !== digest) throw new Error(`Verification resolved digest ${resolved}, expected ${digest}.`);
    } catch (error) {
      if (writeError) {
        throw new AggregateError([writeError, error], `Publication failed. ${writeError.message} ${String(error)}`);
      }
      throw error;
    }
    return receipt;
  } catch (error) {
    throw new Error(`Could not verify candidate image ${imageReference(image)}. ${String(error)}`, { cause: error });
  }
};
