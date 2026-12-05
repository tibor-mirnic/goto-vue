import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { initializeDevelopmentState, runDevelopmentDelivery } from './development.ts';

const sourceSha = 'a'.repeat(40);
const app = (directory: string, version: string, hash: string) => ({ directory, version, hash });
const api = app('api', '1.0.0', '1');
const oldWeb = app('web', '2.1.0', '2');
const newWeb = app('web', '2.1.1-hotfix.1', '3');

let fixture: string;
let stateDirectory: string;
beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'goto-development-delivery-'));
  stateDirectory = join(fixture, 'protected');
  initializeDevelopmentState(stateDirectory);
  mkdirSync(join(fixture, 'target'));
});
afterEach(() => rmSync(fixture, { recursive: true, force: true }));

const publication = (name: string, ...apps: ReturnType<typeof app>[]) => {
  const candidateSha = name.repeat(40);
  const images = apps.map(({ directory, version, hash }) => {
    const packageName = `@demo/${directory}`;
    const repository = `registry.example:5000/team/demo/${directory}`;
    return {
      packageName,
      directory: `apps/${directory}`,
      version,
      repository,
      candidateTag: `candidate-${candidateSha}`,
      digest: `sha256:${hash.repeat(64)}`,
      gitTag: `${packageName}-${version}`,
      versionAlias: `${repository}:${version}`
    };
  });
  const [first] = images;
  const targetVersion = first.version.split('-')[0];
  const [major, minor, patch] = targetVersion.split('.');
  const baseVersion = `${major}.${minor}.${Number(patch) - 1}`;
  const hotfix = first.version.includes('-hotfix.')
    ? {
        packageName: first.packageName,
        baseTag: `${first.packageName}-${baseVersion}`,
        baseTagSha: 'e'.repeat(40),
        baseSha: 'f'.repeat(40),
        baseVersion,
        branchRef: 'refs/heads/maintenance/web',
        sourceSha,
        targetVersion,
        status: 'release',
        version: first.version,
        gitTag: first.gitTag,
        candidateSha
      }
    : undefined;
  const path = join(fixture, `${name}.json`);
  writeFileSync(path, JSON.stringify({ status: 'completed', sourceSha, candidateSha, images, hotfix }), {
    flag: 'wx'
  });
  return path;
};

const target = (packageName: string) => join(fixture, 'target', packageName.split('/')[1]);
const evidence = (path: string) => `${path}.verified`;
const deliver = async (publicationPath: string, beforeWrite?: () => void | Promise<void>) => {
  const writes: string[] = [];
  const outcome = await runDevelopmentDelivery({
    publicationPath,
    stateDirectory,
    accepts: ({ packageName, directory }) => `apps/${packageName.split('/')[1]}` === directory,
    deliver: async ({ packageName, digest }) => {
      await beforeWrite?.();
      const path = target(packageName);
      if (existsSync(path) && readFileSync(path, 'utf8') === digest) return;
      writes.push(packageName);
      writeFileSync(path, digest);
    },
    saveEvidence: () => {
      const path = evidence(publicationPath);
      const bytes = readFileSync(publicationPath);
      if (existsSync(path)) {
        expect(readFileSync(path)).toEqual(bytes);
      } else {
        writeFileSync(path, bytes, { flag: 'wx', mode: 0o444 });
      }
    }
  });
  return { ...outcome, writes };
};

test.each([false, true])('delayed A still delivers API after B selects Vite (interrupted: %s)', async (interrupt) => {
  const a = publication('b', api, oldWeb);
  const b = publication('c', newWeb);
  if (interrupt) {
    await expect(
      deliver(b, () => {
        throw new Error('interrupted before target write');
      })
    ).rejects.toThrow('interrupted before target write');
    expect(existsSync(evidence(b))).toBe(false);
  } else {
    expect((await deliver(b)).writes).toEqual(['@demo/web']);
  }

  expect(await deliver(a)).toEqual({
    status: 'partially-superseded',
    verified: ['@demo/api'],
    superseded: ['@demo/web'],
    writes: ['@demo/api']
  });
  expect(existsSync(evidence(a))).toBe(false);
  expect(existsSync(target('@demo/web'))).toBe(!interrupt);
  expect((await deliver(b)).writes).toEqual(interrupt ? ['@demo/web'] : []);
  expect(readFileSync(target('@demo/web'), 'utf8')).toBe(`sha256:${'3'.repeat(64)}`);
  expect(readFileSync(evidence(b))).toEqual(readFileSync(b));
});

test('retains prior immutable success and skips every write on a fully superseded retry', async () => {
  const a = publication('b', oldWeb);
  const b = publication('c', newWeb);
  const neverDelivered = publication('d', app('web', '2.0.0', '4'));
  await deliver(a);
  const priorEvidence = readFileSync(evidence(a));
  await deliver(b);
  expect(await deliver(a)).toEqual({
    status: 'superseded',
    verified: [],
    superseded: ['@demo/web'],
    writes: []
  });
  expect(readFileSync(evidence(a))).toEqual(priorEvidence);
  expect(priorEvidence).toEqual(readFileSync(a));
  expect(readFileSync(target('@demo/web'), 'utf8')).toBe(`sha256:${'3'.repeat(64)}`);
  expect(await deliver(neverDelivered)).toMatchObject({ status: 'superseded', writes: [] });
  expect(existsSync(evidence(neverDelivered))).toBe(false);
});

test('compares numeric hotfix counters and stable boundaries in both directions', async () => {
  const base = publication('b', oldWeb);
  const two = publication('c', app('web', '2.1.1-hotfix.2', '3'));
  const ten = publication('d', app('web', '2.1.1-hotfix.10', '4'));
  const final = publication('e', app('web', '2.1.1', '5'));
  const later = publication('f', app('web', '2.2.0', '6'));
  for (const path of [base, two, ten, final, later]) {
    expect(await deliver(path)).toMatchObject({ status: 'verified', writes: ['@demo/web'] });
    if (path === ten) expect(await deliver(two)).toMatchObject({ status: 'superseded', writes: [] });
    if (path === final || path === later) {
      expect(await deliver(ten)).toMatchObject({ status: 'superseded', writes: [] });
    }
  }
});

test('orders the full stable version range accepted by publication validation', async () => {
  const a = publication('b', app('web', '1.0.9007199254740992', '1'));
  const b = publication('c', app('web', '1.0.9007199254740993', '2'));
  expect((await deliver(a)).status).toBe('verified');
  expect((await deliver(b)).status).toBe('verified');
  expect((await deliver(a)).status).toBe('superseded');
});

test('reconciles the same publication when Git uses SHA-256 object IDs', async () => {
  const path = publication('b', oldWeb);
  const release = JSON.parse(readFileSync(path, 'utf8'));
  release.sourceSha = 'a'.repeat(64);
  release.candidateSha = 'b'.repeat(64);
  release.images[0].candidateTag = `candidate-${release.candidateSha}`;
  writeFileSync(path, JSON.stringify(release));
  expect((await deliver(path)).writes).toEqual(['@demo/web']);
  expect(await deliver(path)).toMatchObject({ status: 'verified', writes: [] });
});

test('stops before target writes if protected state is lost after a selection', async () => {
  const a = publication('b', oldWeb);
  const b = publication('c', newWeb);
  await deliver(b);
  rmSync(join(stateDirectory, 'selection.json'));
  await expect(deliver(a)).rejects.toThrow(/missing protected development release selections/i);
  expect(readFileSync(target('@demo/web'), 'utf8')).toBe(`sha256:${'3'.repeat(64)}`);
  expect(existsSync(evidence(a))).toBe(false);
});

test.each([
  ['candidate', 'd', oldWeb.hash],
  ['digest', 'b', '3']
])('fails closed on conflicting equal-version %s before delivering any selected app', async (_, candidate, hash) => {
  const a = publication('b', oldWeb);
  const b = publication('c', api, oldWeb);
  const conflict = JSON.parse(readFileSync(b, 'utf8'));
  conflict.candidateSha = candidate.repeat(40);
  for (const image of conflict.images) image.candidateTag = `candidate-${conflict.candidateSha}`;
  conflict.images[1].digest = `sha256:${hash.repeat(64)}`;
  writeFileSync(b, JSON.stringify(conflict));

  expect((await deliver(a)).writes).toEqual(['@demo/web']);
  expect(await deliver(a)).toMatchObject({ status: 'verified', writes: [] });
  await expect(deliver(b)).rejects.toThrow(/conflicting development release.*@demo\/web/i);
  expect(existsSync(target('@demo/api'))).toBe(false);
  expect(existsSync(evidence(b))).toBe(false);
});

test('holds the environment lock through verification and evidence creation', async () => {
  const a = publication('b', api, oldWeb);
  const b = publication('c', newWeb);
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const running = deliver(b, async () => {
    entered.resolve();
    await finish.promise;
  });
  try {
    await entered.promise;
    await expect(deliver(a)).rejects.toThrow(/development environment is locked/i);
    expect(existsSync(target('@demo/api'))).toBe(false);
  } finally {
    finish.resolve();
    await running;
  }
  expect(await deliver(a)).toMatchObject({ status: 'partially-superseded', writes: ['@demo/api'] });
});
