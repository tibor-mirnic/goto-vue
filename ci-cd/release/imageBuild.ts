import { execFileSync, spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';

import { gitIn } from './history.ts';
import { readImageHandoff } from './imageHandoff.ts';
import { dockerfileForApp, readReleaseConfig } from './releaseConfig.ts';

type Candidate = Extract<ReturnType<typeof readImageHandoff>, { status: 'release' }>;
type App = Candidate['apps'][number];
export type CandidateImageBuild = Readonly<App & { candidateSha: string; digest: string }>;
type BuildOptions = {
  cwd: string;
  builder?: string;
  onBuilt?: (image: CandidateImageBuild) => void | Promise<void>;
};
type Options = Parameters<typeof readImageHandoff>[1] & BuildOptions;

const isWithin = (parent: string, path: string) => {
  const rel = relative(parent, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

export const isWithinCandidateCheckout = (path: string, checkout: string, git: ReturnType<typeof gitIn>) => {
  const gitPaths = ['--git-dir', '--git-common-dir'].map((arg) =>
    realpathSync.native(git('rev-parse', '--path-format=absolute', arg).replace(/\n$/, ''))
  );
  return [realpathSync.native(checkout), ...gitPaths].some((parent) => isWithin(parent, path));
};

const checkArchiveAttributes = (cwd: string, candidateSha: string, env: NodeJS.ProcessEnv) => {
  const gitOptions = { cwd, env, maxBuffer: 64 * 1024 * 1024 };
  const tree = execFileSync(
    'git',
    ['--no-replace-objects', 'ls-tree', '--full-tree', '-r', '-t', '-z', candidateSha],
    gitOptions
  );
  const paths: Buffer[] = [];
  for (let start = 0; start < tree.length;) {
    const end = tree.indexOf(0, start);
    const separator = tree.indexOf(9, start);
    const mode = tree.toString('ascii', start, start + 6);
    // Match Git archive's trailing slash on directories and Git links.
    paths.push(tree.subarray(separator + 1, end), Buffer.from(mode === '040000' || mode === '160000' ? '/\0' : '\0'));
    start = end + 1;
  }
  const attributes = execFileSync(
    'git',
    [
      '--no-replace-objects',
      '-c',
      'core.attributesFile=/dev/null',
      '-c',
      'core.ignoreCase=false',
      'check-attr',
      '--cached',
      '-z',
      '--stdin',
      'export-ignore',
      'export-subst'
    ],
    {
      ...gitOptions,
      encoding: 'utf8',
      input: Buffer.concat(paths)
    }
  ).split('\0');
  for (let index = 0; index < attributes.length - 1; index += 3) {
    const [file, attribute, value] = attributes.slice(index, index + 3);
    if (value === 'set')
      throw new Error(`A full candidate archive cannot apply ${attribute} to ${JSON.stringify(file)}.`);
  }
};

const archiveContext = (git: ReturnType<typeof gitIn>, candidateSha: string, temp: string, env: NodeJS.ProcessEnv) => {
  const archiveRepo = join(temp, 'archive.git');
  const isolatedEnv = {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0'
  };
  const objectFormat = git('rev-parse', '--show-object-format').trim();
  gitIn(temp, isolatedEnv)('init', '--bare', '--template=', `--object-format=${objectFormat}`, archiveRepo);
  const archiveEnv = {
    ...isolatedEnv,
    GIT_OBJECT_DIRECTORY: git('rev-parse', '--path-format=absolute', '--git-path', 'objects').replace(/\n$/, '')
  };
  const indexEnv = { ...archiveEnv, GIT_INDEX_FILE: join(temp, 'candidate-index') };
  gitIn(archiveRepo, indexEnv)('read-tree', candidateSha);
  checkArchiveAttributes(archiveRepo, candidateSha, indexEnv);

  const archive = join(temp, 'candidate.tar');
  const context = join(temp, 'context');
  // The isolated bare repository's empty index keeps checkout conversions out of the archive.
  gitIn(archiveRepo, archiveEnv)(
    '-c',
    'core.attributesFile=/dev/null',
    '-c',
    'core.autocrlf=false',
    '-c',
    'tar.umask=0022',
    'archive',
    '--format=tar',
    '--worktree-attributes',
    `--output=${archive}`,
    candidateSha
  );
  mkdirSync(context);
  // Treat tracked ._ files as ordinary entries when extracting with bsdtar.
  execFileSync('tar', ['-xpf', archive, '-C', context], {
    env: { ...env, TAR_OPTIONS: undefined, TAR_READER_OPTIONS: 'tar:!mac-ext' }
  });
  rmSync(archive);
  return context;
};

const checkContextFile = (context: string, file: string, optional = false) => {
  const path = join(context, file);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (optional && !info) return path;
  if (!info || !isWithin(context, realpathSync(path)) || !statSync(path).isFile()) {
    throw new Error(`Expected ${file} to be a file inside the archived candidate.`);
  }
  return path;
};

const runBuild = (
  context: string,
  dockerfile: string,
  metadata: string,
  repository: string,
  env: NodeJS.ProcessEnv,
  builder?: string
) =>
  new Promise<void>((accept, reject) => {
    const args = [
      'buildx',
      'build',
      ...(builder === undefined ? [] : ['--builder', builder]),
      '--file',
      dockerfile,
      '--metadata-file',
      metadata,
      '--output',
      `type=image,name=${repository},push=true,push-by-digest=true,store=false`,
      context
    ];
    const build = spawn('docker', args, { cwd: context, env, stdio: ['ignore', 2, 2] });
    build.once('error', reject);
    build.once('close', (code, signal) => {
      if (code === 0) accept();
      else reject(new Error(`Docker Buildx exited with ${signal ?? code}.`));
    });
  });

const imageMediaTypes = new Set([
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json'
]);

const readBuildDigest = (path: string) => {
  const {
    'containerimage.digest': digest,
    'containerimage.descriptor': descriptor,
    'containerimage.config.digest': configDigest
  }: {
    'containerimage.digest'?: unknown;
    'containerimage.descriptor'?: { digest?: unknown; mediaType?: unknown; size?: unknown };
    'containerimage.config.digest'?: unknown;
  } = JSON.parse(readFileSync(path, 'utf8'));
  // Buildx describes the exported image at the top level even when it is an index.
  if (
    typeof digest !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(digest) ||
    digest === configDigest ||
    descriptor?.digest !== digest ||
    typeof descriptor.mediaType !== 'string' ||
    !imageMediaTypes.has(descriptor.mediaType) ||
    typeof descriptor.size !== 'number' ||
    !Number.isSafeInteger(descriptor.size) ||
    descriptor.size <= 0
  ) {
    throw new Error('Buildx metadata must report the top-level image manifest or index digest.');
  }
  return digest;
};

export const buildImageHandoff = async (handoff: Candidate, { cwd, builder, onBuilt }: BuildOptions) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const git = gitIn(cwd, env);
  const root = realpathSync.native(tmpdir());
  if (isWithinCandidateCheckout(root, handoff.preparationDir, git)) {
    throw new Error(
      'The image build temporary directory must be outside the candidate checkout and its Git directories.'
    );
  }

  const { status, sourceSha, candidateSha, apps, hotfix } = handoff;
  const config = readReleaseConfig(git, sourceSha);
  const temp = mkdtempSync(join(root, 'goto-image-build-'));
  const images: CandidateImageBuild[] = [];
  try {
    const context = archiveContext(git, candidateSha, temp, env);
    checkContextFile(context, '.dockerignore', true);
    const metadata = join(temp, 'build.json');
    for (const app of apps) {
      try {
        const path = dockerfileForApp(config, app.directory);
        const dockerfile = checkContextFile(context, path);
        checkContextFile(context, `${path}.dockerignore`, true);
        await runBuild(context, dockerfile, metadata, app.repository, env, builder);
        const image = { candidateSha, ...app, digest: readBuildDigest(metadata) };
        rmSync(metadata);
        await onBuilt?.(image);
        images.push(image);
      } catch (error) {
        throw new Error(`Could not complete the build for ${app.repository}:${app.candidateTag}. ${String(error)}`, {
          cause: error
        });
      }
    }
    return { status, sourceSha, candidateSha, ...(hotfix && { hotfix }), images };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
};

export const buildCandidateImages = async (json: string, options: Options) => {
  const handoff = readImageHandoff(json, options);
  return handoff.status === 'no-release' ? handoff : buildImageHandoff(handoff, options);
};
