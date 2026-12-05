import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import { readPublishedRelease } from '../publishedRelease.ts';

const sourceSha = 'a'.repeat(40);
const candidateSha = 'b'.repeat(40);
const image = (app: string, version: string, hash: string) => {
  const repository = `registry.example:5000/team/demo/${app}`;
  return {
    packageName: `@demo/${app}`,
    directory: `apps/${app}`,
    version,
    repository,
    candidateTag: `candidate-${candidateSha}`,
    digest: `sha256:${hash.repeat(64)}`,
    gitTag: `@demo/${app}-${version}`,
    versionAlias: `${repository}:${version}`
  };
};
const api = image('api', '2.1.0', '1');
const web = image('web', '3.4.5', '2');
const stable = { status: 'completed', sourceSha, candidateSha, images: [api, web] };
const hotfixImage = image('web', '3.4.5-hotfix.2', '3');
const hotfixBase = {
  packageName: hotfixImage.packageName,
  baseTag: '@demo/web-v3.4.4',
  baseTagSha: 'c'.repeat(40),
  baseSha: 'd'.repeat(40),
  baseVersion: '3.4.4',
  branchRef: 'refs/heads/maintenance/web',
  sourceSha,
  targetVersion: '3.4.5'
};
const hotfix = {
  ...hotfixBase,
  status: 'release',
  version: hotfixImage.version,
  gitTag: hotfixImage.gitTag,
  candidateSha
};

let directory: string;
let publicationPath: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'goto-published-release-'));
  publicationPath = join(directory, 'published-release.json');
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const read = (publication: unknown) => {
  writeFileSync(publicationPath, JSON.stringify(publication));
  return readPublishedRelease(publicationPath);
};

test('retains only the published apps, ordered with exact versions, Git tags and digest references', () => {
  expect(read(stable)).toEqual({
    ...stable,
    images: [
      { ...api, imageReference: `registry.example:5000/team/demo/api@sha256:${'1'.repeat(64)}` },
      { ...web, imageReference: `registry.example:5000/team/demo/web@sha256:${'2'.repeat(64)}` }
    ]
  });
});

test('preserves the verified single-app hotfix and its exact published version', () => {
  const publication = {
    ...stable,
    hotfix: { ...hotfix, branchRef: 'refs/heads/maintenance/field\u00a0reports' },
    images: [hotfixImage]
  };
  expect(read(publication)).toEqual({
    ...publication,
    images: [{ ...hotfixImage, imageReference: `registry.example:5000/team/demo/web@sha256:${'3'.repeat(64)}` }]
  });
});

const callTargets = (publication: unknown, target: (imageReference: string) => void) => {
  const release = read(publication);
  if (release.status === 'completed') {
    for (const { imageReference } of release.images) target(imageReference);
  }
  return release;
};

test.each([
  { status: 'no-release', sourceSha },
  {
    status: 'no-release',
    sourceSha,
    hotfix: { ...hotfixBase, status: 'no-release', version: null, gitTag: null, candidateSha: null }
  }
])('makes zero target calls for a no-release publication', (publication) => {
  const target = vi.fn();
  expect(callTargets(publication, target)).toEqual(publication);
  expect(target).not.toHaveBeenCalled();
});

const { gitTag, versionAlias, ...stageImage } = web;
test.each([
  ['image stage', { ...stable, status: 'release', images: [stageImage] }, /completed publication/i],
  ['annotated tag alone', { gitTag, annotation: `Image: ${web.repository}@${web.digest}` }, /completed publication/i],
  ['aliases pending', { ...stable, images: [{ ...stageImage, gitTag }] }, /version alias/i],
  [
    'invalid repository',
    { ...stable, images: [api, { ...web, repository: `${web.repository}:latest` }] },
    /repository/i
  ],
  ['invalid digest', { ...stable, images: [api, { ...web, digest: 'sha256:abcd' }] }, /digest/i],
  [
    'another app’s repository and digest',
    {
      ...stable,
      images: [
        api,
        { ...web, repository: api.repository, digest: api.digest, versionAlias: `${api.repository}:${web.version}` }
      ]
    },
    /repository/i
  ],
  [
    'mixed registry namespaces',
    {
      ...stable,
      images: [
        api,
        {
          ...web,
          repository: web.repository.replace('/team/', '/archived/'),
          versionAlias: web.versionAlias.replace('/team/', '/archived/')
        }
      ]
    },
    /registry namespace/i
  ],
  ['mismatched Git tag', { ...stable, images: [api, { ...web, gitTag: api.gitTag }] }, /Git tag/i],
  ['duplicate app', { ...stable, images: [api, image('api', '2.2.0', '4')] }, /duplicate app/i],
  [
    'duplicate deployment directory',
    {
      ...stable,
      images: [
        { ...api, directory: 'apps/vite' },
        { ...web, directory: 'apps/vite' }
      ]
    },
    /duplicate deployment directory.*apps\/vite/i
  ],
  ['empty publication', { ...stable, images: [] }, /published image/i],
  ['mismatched hotfix', { ...stable, hotfix, images: [web] }, /hotfix/i]
])('rejects %s before any target call', (_label, publication, message) => {
  const target = vi.fn();
  expect(() => callTargets(publication, target)).toThrow(message);
  expect(target).not.toHaveBeenCalled();
});

test('rejects malformed publication JSON', () => {
  writeFileSync(publicationPath, '{');
  expect(() => readPublishedRelease(publicationPath)).toThrow(/invalid published release JSON/i);
});
