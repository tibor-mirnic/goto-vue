import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import { publishCandidateTag, saveCandidateImageReceipt } from '../imageTag.ts';

const candidateSha = '1'.repeat(40);
const digest = `sha256:${'a'.repeat(64)}`;
const otherDigest = `sha256:${'b'.repeat(64)}`;
const image = {
  candidateSha,
  packageName: '@demo/web',
  directory: 'apps/frontend',
  version: '1.2.3',
  repository: 'registry.example/team/demo/web',
  candidateTag: `candidate-${candidateSha}`
};
const receipt = { ...image, digest };
const reference = `${image.repository}:${image.candidateTag}`;

let receiptDirectory: string;

beforeEach(() => {
  receiptDirectory = mkdtempSync(join(tmpdir(), 'candidate-image-receipts-'));
});

afterEach(() => {
  rmSync(receiptDirectory, { recursive: true, force: true });
});

const fixtureRegistry = (binding?: string) => ({
  resolve: vi.fn(async (_repository: string, _tag: string) => binding),
  publish: vi.fn(async (_repository: string, _tag: string, value: string) => {
    binding = value;
  })
});

test('resumes a matching tag after the write response and lookup are lost', async () => {
  saveCandidateImageReceipt(receiptDirectory, receipt);
  const registry = fixtureRegistry();
  const write = registry.publish.getMockImplementation()!;
  registry.publish.mockImplementationOnce(async (...args) => {
    await write(...args);
    throw new Error('The write response was lost.');
  });
  registry.resolve.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('The registry is unreachable.'));

  await expect(publishCandidateTag(image, { receiptDirectory, registry })).rejects.toThrow(reference);
  await expect(publishCandidateTag(image, { receiptDirectory, registry })).resolves.toEqual(receipt);
  expect(registry.publish).toHaveBeenCalledExactlyOnceWith(image.repository, image.candidateTag, digest);
  expect(registry.resolve).toHaveBeenCalledTimes(3);
  expect(readdirSync(receiptDirectory)).toHaveLength(1);
});

test('reconciles a lost write response with a fresh lookup', async () => {
  saveCandidateImageReceipt(receiptDirectory, receipt);
  const registry = fixtureRegistry();
  const write = registry.publish.getMockImplementation()!;
  registry.publish.mockImplementationOnce(async (...args) => {
    await write(...args);
    throw new Error('The write response was lost.');
  });

  await expect(publishCandidateTag(image, { receiptDirectory, registry })).resolves.toEqual(receipt);
  expect(registry.publish).toHaveBeenCalledTimes(1);
  expect(registry.resolve).toHaveBeenCalledTimes(2);
});

test('finishes interrupted publication from the retained digest', async () => {
  saveCandidateImageReceipt(receiptDirectory, receipt);
  const registry = fixtureRegistry();
  registry.publish.mockRejectedValueOnce(new Error('The write was interrupted.'));

  await expect(publishCandidateTag(image, { receiptDirectory, registry })).rejects.toThrow(reference);
  await expect(publishCandidateTag(image, { receiptDirectory, registry })).resolves.toEqual(receipt);
  expect(registry.publish.mock.calls).toEqual([
    [image.repository, image.candidateTag, digest],
    [image.repository, image.candidateTag, digest]
  ]);
});

test('refuses an existing tag without a trusted receipt', async () => {
  const registry = fixtureRegistry(digest);
  await expect(publishCandidateTag(image, { receiptDirectory, registry })).rejects.toThrow(/trusted build receipt/i);
  expect(registry.publish).not.toHaveBeenCalled();
  expect(await registry.resolve(image.repository, image.candidateTag)).toBe(digest);
});

test('refuses a receipt for a different version even when its digest matches the tag', async () => {
  saveCandidateImageReceipt(receiptDirectory, { ...receipt, version: '0.1.0' });
  const registry = fixtureRegistry(digest);
  await expect(publishCandidateTag(image, { receiptDirectory, registry })).rejects.toThrow(
    /match the planned candidate/
  );
  expect(registry.publish).not.toHaveBeenCalled();
});

test('preserves a conflicting binding', async () => {
  saveCandidateImageReceipt(receiptDirectory, receipt);
  const registry = fixtureRegistry(otherDigest);
  await expect(publishCandidateTag(image, { receiptDirectory, registry })).rejects.toThrow(/conflict/i);
  expect(registry.publish).not.toHaveBeenCalled();
  expect(await registry.resolve(image.repository, image.candidateTag)).toBe(otherDigest);
});

test('does not publish when the initial lookup is inconclusive', async () => {
  saveCandidateImageReceipt(receiptDirectory, receipt);
  const registry = fixtureRegistry(digest);
  registry.resolve.mockRejectedValueOnce(new Error('Access denied.'));
  await expect(publishCandidateTag(image, { receiptDirectory, registry })).rejects.toThrow(/access denied/i);
  expect(registry.publish).not.toHaveBeenCalled();
  expect(await registry.resolve(image.repository, image.candidateTag)).toBe(digest);
});

test('withholds verified status when the fresh lookup returns a different digest', async () => {
  saveCandidateImageReceipt(receiptDirectory, receipt);
  const registry = fixtureRegistry();
  const write = registry.publish.getMockImplementation()!;
  registry.publish.mockImplementationOnce((repository, tag) => write(repository, tag, otherDigest));
  await expect(publishCandidateTag(image, { receiptDirectory, registry })).rejects.toThrow(/verif.*digest/i);
  expect(registry.publish).toHaveBeenCalledTimes(1);
  expect(await registry.resolve(image.repository, image.candidateTag)).toBe(otherDigest);
});

test('preserves the original receipt when another build reports a different digest', async () => {
  saveCandidateImageReceipt(receiptDirectory, receipt);
  saveCandidateImageReceipt(receiptDirectory, receipt);
  expect(() => saveCandidateImageReceipt(receiptDirectory, { ...receipt, digest: otherDigest })).toThrow(/conflict/i);
  expect(readdirSync(receiptDirectory)).toHaveLength(1);
  await expect(publishCandidateTag(image, { receiptDirectory, registry: fixtureRegistry(digest) })).resolves.toEqual(
    receipt
  );
});
