import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

import { beforeEach, expect, test, vi } from 'vite-plus/test';

import { candidateTagRegistry } from '../imageRegistry.ts';

const runCrane = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({
  execFile: Object.assign(() => {}, { [promisify.custom]: runCrane })
}));

const repository = 'registry.example/team/demo/web';
const tag = `candidate-${'1'.repeat(40)}`;
const reference = `${repository}:${tag}`;
const manifestURL = `https://registry.example/v2/team/demo/web/manifests/${tag}`;
const requestError = `Error: fetching manifest ${reference}: GET ${manifestURL}: `;

const craneError = (stderr: string, code: number | string = 1) =>
  Object.assign(new Error('crane failed.'), { code, stderr: Buffer.from(stderr) });

const missingDiagnostic = `${requestError}MANIFEST_UNKNOWN: manifest unknown`;
const statusLine = (status: number, url = manifestURL) => `2026/12/05 00:00:00 <-- ${status} ${url} (1ms)`;

beforeEach(() => {
  runCrane.mockReset();
});

test.each(['oci.image.manifest', 'oci.image.index'])('resolves the exact top-level %s bytes', async (type) => {
  const stdout = Buffer.from(`{ "schemaVersion": 2, "mediaType": "application/vnd.${type}.v1+json" }\n`);
  runCrane.mockResolvedValue({ stdout });
  await expect(candidateTagRegistry.resolve(repository, tag)).resolves.toBe(
    `sha256:${createHash('sha256').update(stdout).digest('hex')}`
  );
  expect(runCrane).toHaveBeenCalledExactlyOnceWith('crane', ['manifest', reference], expect.anything());
});

test.each(['MANIFEST_UNKNOWN', 'NAME_UNKNOWN'])(
  'accepts HTTP 404 with a registry %s diagnostic for the exact candidate tag',
  async (code) => {
    const diagnostic = `${requestError}${code}: missing image`;
    runCrane.mockRejectedValueOnce(craneError(`${diagnostic}\n`));
    runCrane.mockRejectedValueOnce(craneError(`${statusLine(404)}\n${diagnostic}\n`));
    await expect(candidateTagRegistry.resolve(repository, tag)).resolves.toBeUndefined();
    expect(runCrane).toHaveBeenNthCalledWith(2, 'crane', ['--verbose', 'manifest', reference], expect.anything());
  }
);

test('treats NAME_UNKNOWN with HTTP 403 as an inconclusive lookup', async () => {
  const diagnostic = `${requestError}NAME_UNKNOWN: repository unknown`;
  runCrane.mockRejectedValueOnce(craneError(`${diagnostic}\n`));
  runCrane.mockRejectedValueOnce(craneError(`${statusLine(403)}\n${diagnostic}\n`));
  await expect(candidateTagRegistry.resolve(repository, tag)).rejects.toThrow(/authoritative HTTP 404/i);
});

test.each([
  statusLine(403),
  statusLine(400),
  statusLine(404, 'https://auth.example/token'),
  `${statusLine(403)}\n${statusLine(404)}`,
  `${statusLine(404)}\n${statusLine(403)}`
])('fails closed when MANIFEST_UNKNOWN lacks an authoritative 404 for this request (%s)', async (trace) => {
  runCrane.mockRejectedValueOnce(craneError(`${missingDiagnostic}\n`));
  runCrane.mockRejectedValueOnce(craneError(`${trace}\n${missingDiagnostic}\n`));
  await expect(candidateTagRegistry.resolve(repository, tag)).rejects.toThrow(/authoritative HTTP 404/i);
});

test('keeps verbose output out of thrown errors even when Crane truncates the trace', async () => {
  runCrane.mockRejectedValueOnce(craneError(`${missingDiagnostic}\n`));
  const sensitive = 'dummy Authorization: private-debug-value';
  runCrane.mockRejectedValueOnce(
    Object.assign(new Error(sensitive), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stderr: Buffer.from(sensitive) })
  );
  const error = await candidateTagRegistry.resolve(repository, tag).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(error).toHaveProperty('message', expect.stringMatching(/authoritative HTTP 404/i));
  expect(error).not.toHaveProperty('cause');
  expect(error).not.toHaveProperty('stderr');
});

test.each([
  `${requestError}DENIED: access denied`,
  `${requestError}UNAUTHORIZED: authentication required`,
  `${requestError}unexpected status code 404 Not Found: an intermediary returned MANIFEST_UNKNOWN`,
  `${requestError}unexpected status code 404 Not Found: \n${requestError}MANIFEST_UNKNOWN: untrusted body`,
  `${requestError}multiple errors returned: MANIFEST_UNKNOWN: manifest unknown; DENIED: access denied`,
  `Error: fetching manifest ${reference}: GET https://auth.example/token: MANIFEST_UNKNOWN: no token`,
  `${requestError}Get "${manifestURL}": connection refused`
])('treats %s as inconclusive', async (stderr) => {
  runCrane.mockRejectedValue(craneError(stderr));
  await expect(candidateTagRegistry.resolve(repository, tag)).rejects.toThrow('crane failed');
});

test('treats process failures as inconclusive', async () => {
  runCrane.mockRejectedValue(craneError('', 'ENOENT'));
  await expect(candidateTagRegistry.resolve(repository, tag)).rejects.toThrow('crane failed');
});

test('tags the digest directly within the source repository', async () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  runCrane.mockResolvedValue({ stdout: Buffer.alloc(0) });
  await candidateTagRegistry.publish(repository, tag, digest);
  expect(runCrane).toHaveBeenCalledExactlyOnceWith('crane', ['tag', `${repository}@${digest}`, tag], expect.anything());
});
