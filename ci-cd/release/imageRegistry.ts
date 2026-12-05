import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';

export type CandidateTagRegistry = {
  // Return undefined only for authoritative absence. Throw on an inconclusive lookup.
  resolve: (repository: string, tag: string) => Promise<string | undefined>;
  publish: (repository: string, tag: string, digest: string) => Promise<void>;
};

const exec = promisify(execFile);
const runCrane = (args: string[]) => exec('crane', args, { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 });

const craneFailure = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 1 && 'stderr' in error && Buffer.isBuffer(error.stderr)
    ? error.stderr.toString().replace(/\r?\n$/, '')
    : undefined;

const diagnosticPrefix = (reference: string) => `Error: fetching manifest ${reference}: `;

const reportsMissingManifest = (line: string | undefined, reference: string, endpoint: string) =>
  ['MANIFEST_UNKNOWN', 'NAME_UNKNOWN'].some((code) =>
    line?.startsWith(`${diagnosticPrefix(reference)}GET ${endpoint}: ${code}: `)
  );

const possibleMissingEndpoint = (error: unknown, repository: string, tag: string) => {
  const stderr = craneFailure(error);
  if (!stderr || /[\r\n]/.test(stderr)) return undefined;
  const [host, ...path] = repository.split('/');
  const registry = host === 'docker.io' ? 'index.docker.io' : host;
  const endpoint = `${registry}/v2/${path.join('/')}/manifests/${tag}`;
  return [`https://${endpoint}`, `http://${endpoint}`].find((url) =>
    reportsMissingManifest(stderr, `${repository}:${tag}`, url)
  );
};

// Crane's concise error keeps the registry code but drops the HTTP status. Its verbose trace
// records the status and URL. Reject repeated responses and injected diagnostic lines.
const confirmsMissingManifest = (error: unknown, reference: string, endpoint: string) => {
  const lines = craneFailure(error)?.split(/\r?\n/) ?? [];
  const diagnostics = lines.filter((line) => line.startsWith(diagnosticPrefix(reference)));
  const statuses = lines.flatMap((line) => {
    const response = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} <-- (\d{3}) (\S+) \(/.exec(line);
    return response?.[2] === endpoint ? [response[1]] : [];
  });
  return (
    diagnostics.length === 1 &&
    reportsMissingManifest(lines.at(-1), reference, endpoint) &&
    statuses.length === 1 &&
    statuses[0] === '404'
  );
};

const getManifest = async (repository: string, tag: string) => {
  const reference = `${repository}:${tag}`;
  try {
    return (await runCrane(['manifest', reference])).stdout;
  } catch (error) {
    const endpoint = possibleMissingEndpoint(error, repository, tag);
    if (!endpoint) throw error;

    try {
      return (await runCrane(['--verbose', 'manifest', reference])).stdout;
    } catch (probeError) {
      if (confirmsMissingManifest(probeError, reference, endpoint)) return undefined;
      // The verbose error can include sensitive headers. Do not attach its contents or cause.
      throw new Error(`The registry did not return an authoritative HTTP 404 for ${reference}.`);
    }
  }
};

// Uses crane from PATH and its Docker configuration and credential helpers.
export const candidateTagRegistry: CandidateTagRegistry = {
  resolve: async (repository, tag) => {
    const manifest = await getManifest(repository, tag);
    if (manifest === undefined) return undefined;
    if (!manifest.length) throw new Error('Crane returned an empty image manifest.');
    return `sha256:${createHash('sha256').update(manifest).digest('hex')}`;
  },
  publish: async (repository, tag, digest) => {
    await runCrane(['tag', `${repository}@${digest}`, tag]);
  }
};

type TagBinding = { repository: string; tag: string; digest: string };

export const verifyImageTagDigest = async (
  registry: CandidateTagRegistry,
  { repository, tag, digest }: TagBinding,
  absentMessage = 'The tag is absent.'
) => {
  const resolved = await registry.resolve(repository, tag);
  if (resolved === undefined) throw new Error(absentMessage);
  if (resolved !== digest) throw new Error(`Verification resolved digest ${resolved}, expected ${digest}.`);
};

// Require an authoritative absence and immutable tags or serialized authorized writers.
export const publishMissingImageTag = async (registry: CandidateTagRegistry, binding: TagBinding) => {
  const { repository, tag, digest } = binding;
  let writeError: Error | undefined;
  try {
    await registry.publish(repository, tag, digest);
  } catch (error) {
    writeError = error instanceof Error ? error : new Error('The registry write failed.', { cause: error });
  }

  try {
    await verifyImageTagDigest(registry, binding, 'The tag is still absent after publication.');
  } catch (error) {
    if (writeError) {
      throw new AggregateError([writeError, error], `Publication failed. ${writeError.message} ${String(error)}`);
    }
    throw error;
  }
};
