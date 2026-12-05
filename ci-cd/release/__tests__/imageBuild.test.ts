import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test';

import { formatReleaseCommit, formatReleaseTag } from '../evidence.ts';
import { buildCandidateImages } from '../imageBuild.ts';

const apps = [
  { packageName: '@demo/api', directory: 'apps/service', version: '0.1.0' },
  { packageName: '@demo/web', directory: 'apps/frontend', version: '0.2.0' }
];
const registryNamespace = 'registry.example/team';
const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
let fixture: string;
let cwd: string;
let buildLog: string;

const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'core.safecrlf=false', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: gitEnvironment
    }
  ).trim();

const write = (path: string, content: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

const prepare = ({
  missingDockerfile = false,
  escapingDockerfile = false,
  escapePath = 'apps/service/Dockerfile',
  files = {}
}: {
  missingDockerfile?: boolean;
  escapingDockerfile?: boolean;
  escapePath?: string;
  files?: Record<string, string | Buffer>;
} = {}) => {
  write(join(cwd, '.gitignore'), 'dist/\n');
  write(join(cwd, 'packages/shared/source.txt'), 'shared source\n');
  const script = join(cwd, 'packages/shared/build.sh');
  write(script, '#!/bin/sh\nprintf "%s\\n" "$Format:%H$"\n');
  chmodSync(script, 0o755);
  symlinkSync('build.sh', join(cwd, 'packages/shared/build-link'));
  for (const [path, contents] of Object.entries(files)) write(join(cwd, path), contents);
  for (const { packageName, directory } of apps) {
    write(join(cwd, directory, 'package.json'), JSON.stringify({ name: packageName, version: '0.0.0' }));
  }
  if (!missingDockerfile) write(join(cwd, 'apps/service/Dockerfile'), 'FROM scratch\n# api\n');
  write(join(cwd, 'apps/frontend/Dockerfile'), 'FROM scratch\n# web\n');
  if (escapingDockerfile) {
    write(join(fixture, 'host-Dockerfile'), 'FROM scratch\n# host\n');
    symlinkSync(join(fixture, 'host-Dockerfile'), join(cwd, escapePath));
  }
  git('add', '.');
  const fixturePaths = Object.keys(files);
  if (fixturePaths.length) git('add', '--force', '--', ...fixturePaths);
  git('commit', '-qm', 'build: establish the source');
  const sourceSha = git('rev-parse', 'HEAD');
  for (const { packageName, directory, version } of apps) {
    write(join(cwd, directory, 'package.json'), JSON.stringify({ name: packageName, version }));
  }
  const message = formatReleaseCommit(
    apps.map(({ packageName, version }) => ({ packageName, proposedVersion: version }))
  );
  git('add', '.');
  git('commit', '-qm', message.releaseCommitMessage);
  const candidateSha = git('rev-parse', 'HEAD');
  write(join(cwd, 'dist/ignored.txt'), 'ignored host output\n');
  if (missingDockerfile && !escapingDockerfile) {
    git('config', 'core.excludesFile', join(fixture, 'local-excludes'));
    write(join(fixture, 'local-excludes'), '/apps/service/Dockerfile\n');
    write(join(cwd, 'apps/service/Dockerfile'), 'FROM scratch\n# host\n');
  }
  const preparation = JSON.stringify({
    status: 'release',
    preparationDir: cwd,
    sourceSha,
    candidateSha,
    apps,
    gitTags: apps.map(({ packageName, version }) => formatReleaseTag(packageName, version)),
    ...message
  });
  return { preparation, sourceSha, candidateSha };
};

const fakeDocker = `#!/usr/bin/env node
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { basename, dirname, join, relative } = require('node:path');
const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const context = args.at(-1);
const dockerfile = arg('--file');
const directory = relative(context, dirname(dockerfile));
const manifest = JSON.parse(readFileSync(join(context, directory, 'package.json'), 'utf8'));
assert.deepEqual(args.slice(0, 2), ['buildx', 'build']);
assert.equal(arg('--builder'), 'fixture-builder');
assert.equal(basename(dockerfile), 'Dockerfile');
assert.equal(readFileSync(dockerfile, 'utf8'), 'FROM scratch\\n# ' + manifest.name.split('/').at(-1) + '\\n');
assert.equal(readFileSync(join(context, 'packages/shared/source.txt'), 'utf8'), 'shared source\\n');
assert.equal(existsSync(join(context, 'dist')), false);
assert.equal(existsSync(join(context, '.git')), false);
const repository = 'registry.example/team/' + manifest.name.slice(1);
assert.equal(arg('--output'), 'type=image,name=' + repository + ',push=true,push-by-digest=true,store=false');
assert.equal(args.includes('--tag') || args.includes('-t') || args.includes('--load'), false);
const mode = process.env.RELEASE_TEST_MODE;
if (mode === 'fail-second' && directory === 'apps/frontend') process.exit(2);
const descriptor = (mediaType) => ({
  digest: 'sha256:' + createHash('sha256').update(manifest.name + manifest.version + mediaType).digest('hex'),
  mediaType,
  size: 150,
});
const config = descriptor('application/vnd.oci.image.config.v1+json');
const image = descriptor('application/vnd.oci.image.manifest.v1+json');
const top = directory === 'apps/frontend' ? descriptor('application/vnd.oci.image.index.v1+json') : image;
const reported = mode === 'config-digest' || mode === 'config-as-descriptor'
  ? config
  : mode === 'child-digest' && directory === 'apps/frontend' ? image : top;
writeFileSync(arg('--metadata-file'), JSON.stringify({
  'containerimage.digest': reported.digest,
  'containerimage.descriptor': mode === 'config-as-descriptor' ? config : top,
  'containerimage.config.digest': mode === 'config-as-descriptor' ? undefined : config.digest,
}));
appendFileSync(process.env.RELEASE_TEST_LOG, JSON.stringify({
  context, directory, manifest, digest: top.digest, repository,
}) + '\\n');
`;

const build = ({ preparation, sourceSha }: ReturnType<typeof prepare>, onBuilt = vi.fn()) =>
  buildCandidateImages(preparation, { cwd, sourceSha, registryNamespace, builder: 'fixture-builder', onBuilt });

const reads = () =>
  readFileSync(buildLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

const readBlob = (sha: string, path: string) =>
  execFileSync('git', ['cat-file', 'blob', `${sha}:${path}`], { cwd, env: gitEnvironment });

beforeEach(() => {
  fixture = realpathSync(mkdtempSync(join(tmpdir(), 'release-image-build-')));
  cwd = join(fixture, 'candidate');
  mkdirSync(cwd);
  const scratch = join(fixture, 'scratch');
  mkdirSync(scratch);
  buildLog = join(fixture, 'builds.jsonl');
  git('init', '-qb', 'main');
  git('config', 'user.name', 'Release Fixture');
  git('config', 'user.email', 'fixture@example.test');
  const docker = join(fixture, 'bin/docker');
  write(docker, fakeDocker);
  chmodSync(docker, 0o755);
  vi.stubEnv('PATH', `${dirname(docker)}${delimiter}${process.env.PATH}`);
  vi.stubEnv('RELEASE_TEST_LOG', buildLog);
  vi.stubEnv('TMPDIR', scratch);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

test('builds the selected apps from one archived root and pushes their exact manifest and index by digest', async () => {
  const handoff = prepare();
  git('config', 'core.autocrlf', 'true');
  const refs = git('show-ref', '--head');
  const index = readFileSync(join(cwd, '.git/index'));
  const onBuilt = vi.fn(async () => {
    await Promise.resolve();
    expect(reads()).toHaveLength(onBuilt.mock.calls.length);
  });
  const result = await build(handoff, onBuilt);
  const [manifest, imageIndex] = reads();
  expect(manifest.context).toBe(imageIndex.context);
  expect(dirname(manifest.context)).toMatch(`${fixture}/scratch/`);
  expect(existsSync(manifest.context)).toBe(false);
  expect(manifest.manifest.version).toBe('0.1.0');
  expect(imageIndex.manifest.version).toBe('0.2.0');
  expect(result).toMatchObject({
    status: 'release',
    sourceSha: handoff.sourceSha,
    candidateSha: handoff.candidateSha,
    images: apps.map((app, index) => ({
      ...app,
      candidateSha: handoff.candidateSha,
      repository: `${registryNamespace}/${app.packageName.slice(1)}`,
      candidateTag: `candidate-${handoff.candidateSha}`,
      digest: [manifest, imageIndex][index].digest
    }))
  });
  if (result.status !== 'release') throw new Error('Expected uploaded images.');
  expect(onBuilt.mock.calls).toEqual(result.images.map((image) => [image]));
  expect(git('show-ref', '--head')).toBe(refs);
  expect(readFileSync(join(cwd, '.git/index'))).toEqual(index);
  expect(readFileSync(join(cwd, 'dist/ignored.txt'), 'utf8')).toBe('ignored host output\n');
});

describe('failed or incomplete build output', () => {
  test.each(['config-digest', 'child-digest', 'config-as-descriptor'])(
    'rejects Buildx reporting %s as the result',
    async (mode) => {
      const handoff = prepare();
      const onBuilt = vi.fn();
      vi.stubEnv('RELEASE_TEST_MODE', mode);
      await expect(build(handoff, onBuilt)).rejects.toThrow(/top-level.*digest/i);
      expect(onBuilt).toHaveBeenCalledTimes(mode === 'child-digest' ? 1 : 0);
    }
  );

  test('preserves the first build and leaves no evidence for a failed second build', async () => {
    const handoff = prepare();
    const onBuilt = vi.fn();
    vi.stubEnv('RELEASE_TEST_MODE', 'fail-second');
    await expect(build(handoff, onBuilt)).rejects.toThrow(/registry\.example\/team\/demo\/web/);
    expect(onBuilt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(apps[0]));
    expect(existsSync(reads()[0].context)).toBe(false);
  });

  test('stops before the next build if per-app receipt handling fails', async () => {
    const handoff = prepare();
    const onBuilt = vi.fn().mockRejectedValue(new Error('Receipt could not be saved.'));
    await expect(build(handoff, onBuilt)).rejects.toThrow(/Receipt could not be saved/);
    expect(reads()).toHaveLength(1);
  });
});

test.each([{ missingDockerfile: true }, { missingDockerfile: true, escapingDockerfile: true }])(
  'rejects missing or escaping archived Dockerfile (%j)',
  async (options) => {
    await expect(build(prepare(options))).rejects.toThrow(/apps\/service\/Dockerfile/);
    expect(existsSync(buildLog)).toBe(false);
  }
);

test('rejects a configured Dockerfile that links outside the archived candidate even if the default exists', async () => {
  const handoff = prepare({
    escapingDockerfile: true,
    escapePath: 'apps/service/Containerfile',
    files: { 'ci-cd/release.yaml': 'schemaVersion: 1\nimages:\n  dockerfile: "{appDir}/Containerfile"\n' }
  });

  await expect(build(handoff)).rejects.toThrow(/apps\/service\/Containerfile.*inside the archived candidate/i);
  expect(existsSync(buildLog)).toBe(false);
});

test('rejects a temporary directory inside the candidate before writing the archive', async () => {
  const handoff = prepare();
  const link = join(fixture, 'checkout-link');
  symlinkSync(cwd, link);
  vi.stubEnv('TMPDIR', join(link, 'dist'));
  await expect(build(handoff)).rejects.toThrow(/outside.*checkout/i);
  expect(existsSync(buildLog)).toBe(false);
});

test('materializes the same committed files, bytes and modes with runner-local line endings', async () => {
  const handoff = prepare({ files: { 'packages/shared/settings.txt': 'settings\n' } });
  const script = 'packages/shared/build.sh';
  const link = 'packages/shared/build-link';
  const snapshots: unknown[] = [];
  const onBuilt = vi.fn(() => {
    const { context } = reads().at(-1);
    snapshots.push({
      files: readdirSync(context, { encoding: 'utf8', recursive: true }).sort((left, right) =>
        left.localeCompare(right)
      ),
      script: readFileSync(join(context, script)),
      scriptMode: lstatSync(join(context, script)).mode & 0o777,
      link: readlinkSync(join(context, link))
    });
  });

  const expected = {
    files: git('ls-tree', '--full-tree', '-r', '-t', '--name-only', '-z', handoff.candidateSha)
      .split('\0')
      .slice(0, -1)
      .sort((left, right) => left.localeCompare(right)),
    script: readBlob(handoff.candidateSha, script),
    scriptMode: 0o755,
    link: 'build.sh'
  };
  await build(handoff, onBuilt);
  expect(snapshots.splice(0)).toEqual([expected, expected]);

  write(join(cwd, '.git/info/attributes'), `${script} text eol=crlf\n`);
  await build(handoff, onBuilt);
  expect(snapshots.splice(0)).toEqual([expected, expected]);

  const xdg = join(fixture, 'xdg');
  vi.stubEnv('XDG_CONFIG_HOME', xdg);
  write(join(xdg, 'git/attributes'), 'packages/shared/settings.txt export-ignore\n');
  write(join(cwd, '.git/info/attributes'), `${script} text eol=crlf export-subst\n`);
  await build(handoff, onBuilt);
  expect(snapshots).toEqual([expected, expected]);
});

test('uses the committed bytes for files with checkout conversions in the candidate', async () => {
  const script = 'packages/shared/build.sh';
  const encoded = 'packages/shared/encoded.txt';
  const handoff = prepare({
    files: {
      '.gitattributes': `${script} text eol=crlf ident\n${encoded} working-tree-encoding=UTF-16LE\n`,
      [script]: '#!/bin/sh\n# $Id$\n',
      [encoded]: Buffer.from('encoded source\n', 'utf16le')
    }
  });

  const onBuilt = vi.fn(() => {
    const { context } = reads().at(-1);
    expect(readFileSync(join(context, script))).toEqual(readBlob(handoff.candidateSha, script));
    expect(readFileSync(join(context, encoded))).toEqual(Buffer.from('encoded source\n'));
  });
  await build(handoff, onBuilt);
  expect(onBuilt).toHaveBeenCalledTimes(2);
});

test('materializes tracked dot-underscore files as regular build inputs', async () => {
  const path = 'packages/shared/._build.sh';
  const handoff = prepare({ files: { [path]: 'ordinary tracked bytes\n' } });
  const onBuilt = vi.fn(() => {
    const { context } = reads().at(-1);
    expect(readFileSync(join(context, path))).toEqual(readBlob(handoff.candidateSha, path));
  });

  await build(handoff, onBuilt);
  expect(onBuilt).toHaveBeenCalledTimes(2);
});

test.each([
  ['packages/shared/', 'export-ignore'],
  ['packages/shared/build.sh', 'export-subst']
])('rejects a committed archive rule on %s that applies %s', async (path, attribute) => {
  const handoff = prepare({ files: { '.gitattributes': `${path} ${attribute}\n` } });
  write(join(cwd, '.git/info/attributes'), `${path} -${attribute}\n`);
  await expect(build(handoff)).rejects.toThrow(
    `A full candidate archive cannot apply ${attribute} to ${JSON.stringify(path)}.`
  );
  expect(existsSync(buildLog)).toBe(false);
});

test('matches committed archive rules against paths with exact case', async () => {
  const handoff = prepare({ files: { '.gitattributes': 'packages/shared/BUILD.SH export-ignore\n' } });
  const onBuilt = vi.fn();

  await build(handoff, onBuilt);
  expect(onBuilt).toHaveBeenCalledTimes(2);
});

test('returns no release without a checkout, registry or Docker', async () => {
  const sourceSha = 'a'.repeat(40);
  const preparation = JSON.stringify({
    status: 'no-release',
    sourceSha,
    apps: [{ packageName: '@demo/api', proposedVersion: null }],
    releaseCommitSubject: null,
    releaseCommitMessage: null,
    gitTags: []
  });
  expect(await buildCandidateImages(preparation, { cwd: join(fixture, 'absent'), sourceSha })).toEqual({
    status: 'no-release',
    sourceSha
  });
  expect(existsSync(buildLog)).toBe(false);
});
