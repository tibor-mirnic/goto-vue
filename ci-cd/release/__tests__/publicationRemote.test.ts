import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { formatReleaseTagAnnotation } from '../evidence.ts';
import { publishRelease } from '../publication.ts';
import { inspectRemoteRelease, openPublicationRemote } from '../publicationRemote.ts';

const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const git = (directory: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Release Fixture',
      '-c',
      'user.email=fixture@example.test',
      '-c',
      'tag.gpgsign=false',
      ...args
    ],
    { cwd: directory, encoding: 'utf8', env: gitEnvironment, stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();

const gitTags = ['@sample/api-1.0.0', '@sample/web-1.0.0'];
const images = [
  { repository: 'registry.example.test/team/api', digest: `sha256:${'a'.repeat(64)}` },
  { repository: '[2001:db8::1]:5443/team/web', digest: `sha256:${'b'.repeat(64)}` }
];
let fixture: string;
let cwd: string;
let remote: string;
let baseSha: string;
let sourceSha: string;
let candidateSha: string;
let tree: string;

const commit = (directory: string, message: string, ...parents: string[]) =>
  git(directory, 'commit-tree', tree, '-m', message, ...parents.flatMap((parent) => ['-p', parent]));

const setBranch = (ref: string, sha: string) => git(remote, 'update-ref', ref, sha);
const setMain = (sha: string) => setBranch('refs/heads/main', sha);
const setTag = (index: number, object: string) => git(remote, 'update-ref', `refs/tags/${gitTags[index]}`, object);
const tag = (index: number, target = candidateSha, annotation = formatReleaseTagAnnotation(images[index])) =>
  git(remote, 'tag', '-a', gitTags[index], '-m', annotation, target);
const publish = () => {
  setMain(candidateSha);
  gitTags.forEach((_, index) => tag(index));
};

const inspect = () => inspectRemoteRelease({ sourceSha, candidateSha, gitTags, images }, { cwd });

const branchRef = 'refs/heads/hotfix/sample-1.0.1';
const baseTag = '@sample/api-1.0.0';
const hotfixTag = '@sample/api-1.0.1-hotfix.1';
const nextHotfixTag = '@sample/api-1.0.1-hotfix.2';
const setUpHotfix = () => {
  git(remote, 'tag', '-a', baseTag, '-m', formatReleaseTagAnnotation(images[0]), baseSha);
  const baseTagSha = git(remote, 'rev-parse', `refs/tags/${baseTag}`);
  setBranch(branchRef, sourceSha);
  setMain(baseSha);
  return {
    baseSha,
    baseTag,
    baseTagSha,
    branchRef,
    packageName: '@sample/api',
    baseVersion: '1.0.0',
    version: '1.0.1-hotfix.1'
  };
};
const makeHotfixTag = () =>
  git(remote, 'tag', '-a', hotfixTag, '-m', formatReleaseTagAnnotation(images[0]), candidateSha);
const inspectHotfix = (hotfix: ReturnType<typeof setUpHotfix>) => {
  const release = { sourceSha, candidateSha, gitTags: [hotfixTag], images: [images[0]], hotfix };
  return inspectRemoteRelease(release, { cwd });
};

const localRefs = () => git(cwd, 'show-ref', '--head');
const remoteRefs = () => git(remote, 'show-ref', '--head');

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'publication-remote-'));
  cwd = join(fixture, 'checkout');
  remote = join(fixture, 'publication.git');
  mkdirSync(cwd);
  git(cwd, 'init', '-q', '-b', 'main');
  tree = git(cwd, 'write-tree');
  baseSha = commit(cwd, 'chore: release 1 app');
  sourceSha = commit(cwd, 'fix: handle empty input', baseSha);
  candidateSha = commit(cwd, 'chore: release 2 apps', sourceSha);
  git(cwd, 'update-ref', 'refs/heads/main', sourceSha);
  git(cwd, 'update-ref', 'refs/heads/candidate', candidateSha);
  git(fixture, 'clone', '--bare', '--no-hardlinks', cwd, remote);
  git(remote, 'update-ref', '-d', 'refs/heads/candidate');
  git(cwd, 'remote', 'add', 'origin', '../publication.git');
  git(cwd, 'update-ref', 'refs/remotes/origin/main', sourceSha);
  git(cwd, 'switch', '-q', '--detach', candidateSha);
});

afterEach(() => rmSync(fixture, { recursive: true, force: true }));

test('recognizes a fresh publication from the remote and ignores conflicting local refs', () => {
  git(cwd, 'update-ref', 'refs/remotes/origin/main', candidateSha);
  git(cwd, 'update-ref', `refs/tags/${gitTags[0]}`, sourceSha);
  const previousLocal = localRefs();
  const previousRemote = remoteRefs();

  expect(inspect()).toEqual({ status: 'fresh', mainSha: sourceSha });
  expect(localRefs()).toBe(previousLocal);
  expect(remoteRefs()).toBe(previousRemote);
});

test('ignores unrelated refs with a matching suffix', () => {
  git(remote, 'update-ref', 'refs/tags/other/refs/heads/main', sourceSha);
  git(remote, 'update-ref', `refs/tags/other/refs/tags/${gitTags[0]}`, sourceSha);

  expect(inspect()).toEqual({ status: 'fresh', mainSha: sourceSha });
});

test('recognizes a completed publication after a user commit on main with no checkout or ref updates', () => {
  publish();
  const config = join(cwd, '.git/config');
  const previousConfig = readFileSync(config, 'utf8');
  const previousObjects = git(cwd, 'count-objects', '-v');
  expect(inspect()).toEqual({ status: 'completed', mainSha: candidateSha });

  const mainSha = commit(remote, 'fix: adjust the example', candidateSha);
  setMain(mainSha);
  const previousLocal = localRefs();
  const previousRemote = remoteRefs();

  expect(inspect()).toEqual({ status: 'completed', mainSha });
  expect(localRefs()).toBe(previousLocal);
  expect(git(cwd, 'status', '--porcelain')).toBe('');
  expect(existsSync(join(cwd, '.git/FETCH_HEAD'))).toBe(false);
  expect(readFileSync(config, 'utf8')).toBe(previousConfig);
  expect(git(cwd, 'count-objects', '-v')).toBe(previousObjects);
  expect(remoteRefs()).toBe(previousRemote);
});

test('requires replanning when main changes before publication', () => {
  const mainSha = commit(remote, 'fix: a competing change', sourceSha);
  setMain(mainSha);
  expect(inspect()).toEqual({ status: 'stale', mainSha });
});

test('does not classify truncated first-parent history as stale', () => {
  const nextSha = commit(remote, 'fix: adjust the example', candidateSha);
  const mainSha = commit(remote, 'fix: handle another case', nextSha);
  setMain(mainSha);
  const shallow = join(fixture, 'shallow.git');
  git(fixture, 'clone', '--bare', '--depth=1', `file://${remote}`, shallow);
  git(cwd, 'remote', 'set-url', '--push', 'origin', '../shallow.git');

  expect(inspect).toThrow(/publication objects|first-parent/i);
});

test('inspects the publication destination when its push URL differs from its fetch URL', () => {
  const fetchOnly = join(fixture, 'fetch.git');
  git(fixture, 'clone', '--bare', '--no-hardlinks', remote, fetchOnly);
  git(cwd, 'remote', 'set-url', 'origin', '../fetch.git');
  git(cwd, 'remote', 'set-url', '--push', 'origin', '../publication.git');
  publish();

  expect(inspect()).toEqual({ status: 'completed', mainSha: candidateSha });
});

test('reads the push URL after Git applies its configured rewrite once', () => {
  git(cwd, 'remote', 'set-url', 'origin', 'example:publication.git');
  git(cwd, 'config', 'url.../.pushInsteadOf', 'example:');
  git(cwd, 'config', 'url.../other.git.insteadOf', '../publication.git');
  publish();

  expect(inspect()).toEqual({ status: 'completed', mainSha: candidateSha });
});

test('pins one rewritten destination across inspection, push and reconciliation', () => {
  const other = join(fixture, 'other.git');
  git(fixture, 'clone', '--bare', '--no-hardlinks', remote, other);
  git(cwd, 'remote', 'set-url', 'origin', 'example:publication.git');
  git(cwd, 'config', 'url.../.pushInsteadOf', 'example:');
  git(cwd, 'config', 'url.../other.git.insteadOf', '../publication.git');
  git(cwd, 'config', 'url.../other.git.pushInsteadOf', 'goto-publication:');
  for (const [index, name] of gitTags.entries()) {
    git(cwd, 'tag', '-a', name, '-m', formatReleaseTagAnnotation(images[index]), candidateSha);
  }
  const release = { sourceSha, candidateSha, gitTags, images };
  const publication = openPublicationRemote({ cwd });
  const before = localRefs();
  expect(publication.inspect(release).status).toBe('fresh');

  git(cwd, 'remote', 'set-url', '--push', 'origin', '../other.git');
  publication.transportGit(
    'push the release',
    'push',
    '--atomic',
    '--',
    publication.address,
    `${candidateSha}:refs/heads/main`,
    ...gitTags.map((name) => `refs/tags/${name}:refs/tags/${name}`)
  );

  expect(publication.inspect(release).status).toBe('completed');
  expect(localRefs()).toBe(before);
  expect(git(other, 'rev-parse', 'refs/heads/main')).toBe(sourceSha);
  expect(git(other, 'tag', '--list')).toBe('');
});

test('pushes without updating tracking refs for the configured remote', () => {
  const publication = openPublicationRemote({ cwd });
  const before = localRefs();

  publication.transportGit(
    'push the release',
    'push',
    '--atomic',
    '--',
    publication.address,
    `${candidateSha}:refs/heads/main`
  );

  expect(localRefs()).toBe(before);
  expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(candidateSha);
});

test('uses the named remote services during publication while preserving unrelated refs', () => {
  const remoteName = 'Release.Channel';
  const marker = join(fixture, 'transport-calls');
  const hooks = join(fixture, 'remote-hooks');
  const main = 'refs/heads/main';
  const sentinel = 'refs/heads/sentinel';
  writeFileSync(marker, '');
  git(cwd, 'remote', 'rename', 'origin', remoteName);
  git(cwd, 'config', `remote.${remoteName}.mirror`, 'true');
  git(cwd, 'config', `remote.${remoteName}.push`, `+refs/heads/candidate:${sentinel}`);
  git(cwd, 'config', '--add', `remote.${remoteName}.fetch`, `+${main}:refs/heads/implicit`);

  git(remote, 'config', 'uploadpack.hideRefs', main);
  git(remote, 'config', 'core.hooksPath', hooks);
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-receive'), '#!/bin/sh\n[ "${GOTO_FIXTURE_RECEIVE_PACK:-}" = enabled ]\n', {
    mode: 0o700
  });
  for (const [key, service, command] of [
    ['uploadpack', 'upload-pack', `exec git -c 'uploadpack.hideRefs=!${main}' upload-pack "$@"`],
    ['receivepack', 'receive-pack', 'GOTO_FIXTURE_RECEIVE_PACK=enabled exec git receive-pack "$@"']
  ]) {
    const executable = join(fixture, service);
    writeFileSync(
      executable,
      `#!/bin/sh\nset -eu\nprintf '%s\\n' ${service} >> "\${0%/*}/transport-calls"\n${command}\n`,
      { mode: 0o700 }
    );
    git(cwd, 'config', `remote.${remoteName}.${key}`, executable);
  }
  expect(git(cwd, 'ls-remote', remote, main)).toBe('');
  expect(() => git(cwd, 'push', remote, `${candidateSha}:${main}`)).toThrow(/pre-receive hook declined/);

  setBranch(sentinel, baseSha);
  const before = localRefs();

  expect(publishRelease({ sourceSha, candidateSha, gitTags, images }, { cwd, remote: remoteName })).toEqual({
    status: 'completed',
    branchRef: main,
    branchSha: candidateSha
  });

  expect(readFileSync(marker, 'utf8')).toBe('upload-pack\nreceive-pack\nupload-pack\n');
  expect(git(remote, 'rev-parse', sentinel)).toBe(baseSha);
  expect(git(remote, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe(`${main}\n${sentinel}`);

  const mainSha = commit(remote, 'fix: refine the example', candidateSha);
  setMain(mainSha);
  writeFileSync(marker, '');
  expect(inspectRemoteRelease({ sourceSha, candidateSha, gitTags, images }, { cwd, remote: remoteName })).toEqual({
    status: 'completed',
    mainSha
  });
  expect(readFileSync(marker, 'utf8')).toBe('upload-pack\nupload-pack\n');
  expect(localRefs()).toBe(before);
});

test('preserves the named remote proxy authentication and an empty proxy override', () => {
  git(cwd, 'config', 'remote.origin.proxy', 'http://proxy.example.test:8080');
  git(cwd, 'config', '--add', 'remote.origin.proxy', '');
  git(cwd, 'config', 'remote.origin.proxyAuthMethod', 'basic');

  const { address, transportGit } = openPublicationRemote({ cwd });
  const readConfig = (key: string) =>
    transportGit('read fixture transport settings', 'config', '--null', '--get', `remote.${address}.${key}`);

  expect(readConfig('proxy')).toBe('\0');
  expect(readConfig('proxyAuthMethod')).toBe('basic\0');
});

test('rejects a candidate on main with a partial tag set', () => {
  setMain(candidateSha);
  tag(0);

  expect(inspect).toThrow(/missing.*@sample\/web-1\.0\.0/i);
});

test('rejects a candidate on main with no planned tags', () => {
  setMain(candidateSha);

  expect(inspect).toThrow(/missing.*@sample\/api-1\.0\.0/i);
});

test('rejects planned tags when the candidate is only reachable through a merge side parent', () => {
  publish();
  const other = commit(remote, 'fix: a competing change', sourceSha);
  const merge = commit(remote, 'merge: incorporate the candidate', other, candidateSha);
  setMain(merge);

  expect(inspect).toThrow(/first-parent/i);
});

test('rejects a lightweight tag in a completed-looking publication', () => {
  setMain(candidateSha);
  tag(0);
  setTag(1, candidateSha);

  expect(inspect).toThrow(/@sample\/web-1\.0\.0.*annotated/i);
});

test('rejects an annotated tag that targets a different commit', () => {
  setMain(candidateSha);
  tag(0);
  tag(1, sourceSha);

  expect(inspect).toThrow(/@sample\/web-1\.0\.0.*directly/i);
});

test('rejects an annotated tag whose embedded name differs from the ref', () => {
  setMain(candidateSha);
  tag(0);
  git(remote, 'tag', '-a', 'other', '-m', formatReleaseTagAnnotation(images[1]), candidateSha);
  setTag(1, git(remote, 'rev-parse', 'refs/tags/other'));

  expect(inspect).toThrow(/@sample\/web-1\.0\.0.*name/i);
});

test('rejects a nested annotated tag even when it peels to the candidate commit', () => {
  setMain(candidateSha);
  tag(0);
  tag(1, `refs/tags/${gitTags[0]}`);

  expect(inspect).toThrow(/@sample\/web-1\.0\.0.*directly/i);
});

test.each([
  { ...images[1], digest: images[0].digest },
  { ...images[1], repository: images[0].repository }
])('rejects a tag carrying a mismatched image $repository@$digest', (image) => {
  setMain(candidateSha);
  tag(0);
  tag(1, candidateSha, formatReleaseTagAnnotation(image));

  expect(inspect).toThrow(/@sample\/web-1\.0\.0.*image/i);
});

test('fails closed when the main ref is absent', () => {
  git(remote, 'update-ref', '-d', 'refs/heads/main');

  expect(inspect).toThrow(/refs\/heads\/main/i);
});

test('fails closed when the ref lookup cannot read the publication destination', () => {
  const missing = '../missing=private-value.git';
  git(cwd, 'remote', 'set-url', '--push', 'origin', missing);

  expect(inspect).toThrow(/read.*origin/i);
  expect(inspect).not.toThrow(/private-value/);
});

test('fails closed when the remote has multiple push destinations', () => {
  git(cwd, 'remote', 'set-url', '--add', '--push', 'origin', '../publication.git');
  git(cwd, 'remote', 'set-url', '--add', '--push', 'origin', '../other.git');

  expect(inspect).toThrow(/one.*push destination/i);
});

test('inspects the selected hotfix branch while main is at another commit', () => {
  const hotfix = setUpHotfix();
  const before = remoteRefs();

  expect(inspectHotfix(hotfix)).toEqual({ status: 'fresh', branchRef, branchSha: sourceSha });
  expect(remoteRefs()).toBe(before);
});

test('recognizes the current hotfix after another commit advances the selected branch before local refresh', () => {
  const hotfix = setUpHotfix();
  git(
    remote,
    'tag',
    '-a',
    hotfixTag,
    '-m',
    `${formatReleaseTagAnnotation(images[0])}\nHotfix-Impact-Policy: 2`,
    candidateSha
  );
  const branchSha = commit(remote, 'fix: refine the hotfix', candidateSha);
  setBranch(branchRef, branchSha);
  git(remote, 'tag', '-a', nextHotfixTag, '-m', formatReleaseTagAnnotation(images[0]), branchSha);

  expect(inspectHotfix(hotfix)).toEqual({ status: 'completed', branchRef, branchSha });
  expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(baseSha);
  expect(git(remote, 'rev-parse', `refs/tags/${baseTag}`)).toBe(hotfix.baseTagSha);
});

test('requires a refreshed local snapshot for an older remote hotfix tag', () => {
  const hotfix = setUpHotfix();
  makeHotfixTag();
  setBranch(branchRef, candidateSha);

  expect(() => inspectHotfix(hotfix)).toThrow(/fetch.*branch.*tags/i);
});

test('requires the exact verified published hotfix tag and branch before recovering aliases', () => {
  const hotfix = setUpHotfix();
  const tagRef = `refs/tags/${hotfixTag}`;
  git(cwd, 'tag', '-a', hotfixTag, '-m', formatReleaseTagAnnotation(images[0]), candidateSha);
  const publishedHotfixTagSha = git(cwd, 'rev-parse', tagRef);
  const release = { sourceSha, candidateSha, gitTags: [hotfixTag], images: [images[0]], hotfix, publishedHotfixTagSha };
  const inspectPublished = () => inspectRemoteRelease(release, { cwd });
  expect(inspectPublished).toThrow(/published hotfix tag.*verified/i);

  git(cwd, 'push', 'origin', `${candidateSha}:${branchRef}`, tagRef);
  expect(inspectPublished()).toEqual({ status: 'completed', branchRef, branchSha: candidateSha });

  git(
    remote,
    'tag',
    '-fa',
    hotfixTag,
    '-m',
    `${formatReleaseTagAnnotation(images[0])}\nOther provenance`,
    candidateSha
  );
  expect(inspectPublished).toThrow(/published hotfix tag.*verified/i);
});

test('requires replanning when the selected hotfix branch advances before publication', () => {
  const hotfix = setUpHotfix();
  const branchSha = commit(remote, 'fix: a competing change', sourceSha);
  setBranch(branchRef, branchSha);

  expect(inspectHotfix(hotfix)).toEqual({ status: 'stale', branchRef, branchSha });
});

test('rejects a matching candidate and tag published on a competing hotfix branch', () => {
  const hotfix = setUpHotfix();
  setBranch('refs/heads/hotfix/competing', candidateSha);
  makeHotfixTag();

  expect(() => inspectHotfix(hotfix)).toThrow(/candidate.*absent.*first-parent/i);
});

test('requires the exact verified remote base tag object', () => {
  const hotfix = setUpHotfix();
  git(remote, 'tag', '-fa', baseTag, '-m', formatReleaseTagAnnotation(images[1]), baseSha);

  expect(() => inspectHotfix(hotfix)).toThrow(/base tag.*verified/i);
});

test('requires the remote base tag to be unambiguous', () => {
  const hotfix = setUpHotfix();
  git(remote, 'tag', '-a', '@sample/api-v1.0.0', '-m', formatReleaseTagAnnotation(images[0]), baseSha);

  expect(() => inspectHotfix(hotfix)).toThrow(/ambiguous.*base.*tag/i);
});

test('rejects the verified base when it only appears on a source side parent', () => {
  const hotfix = setUpHotfix();
  const other = commit(remote, 'fix: an unrelated first parent');
  sourceSha = commit(remote, 'merge: incorporate the base', other, baseSha);
  setBranch(branchRef, sourceSha);

  expect(() => inspectHotfix(hotfix)).toThrow(/base.*first-parent/i);
});

test('requires the selected hotfix branch to exist', () => {
  const hotfix = setUpHotfix();
  git(remote, 'update-ref', '-d', branchRef);

  expect(() => inspectHotfix(hotfix)).toThrow(branchRef);
});

test('rejects a symbolic hotfix branch that could redirect a push to main', () => {
  const hotfix = setUpHotfix();
  setMain(sourceSha);
  git(remote, 'symbolic-ref', branchRef, 'refs/heads/main');

  expect(() => inspectHotfix(hotfix)).toThrow(/must be a direct ref/i);
});

test('requires the exact verified prior hotfix tag object before the next publication', () => {
  const hotfix = { ...setUpHotfix(), version: '1.0.1-hotfix.2' };
  git(remote, 'tag', '-a', hotfixTag, '-m', formatReleaseTagAnnotation(images[0]), sourceSha);
  const priorHotfixTags = [{ name: hotfixTag, objectSha: git(remote, 'rev-parse', `refs/tags/${hotfixTag}`) }];
  const release = { sourceSha, candidateSha, gitTags: [nextHotfixTag], images: [images[0]], hotfix, priorHotfixTags };
  const inspectNext = () => inspectRemoteRelease(release, { cwd });
  expect(inspectNext()).toEqual({ status: 'fresh', branchRef, branchSha: sourceSha });

  git(remote, 'tag', '-fa', hotfixTag, '-m', formatReleaseTagAnnotation(images[1]), sourceSha);
  expect(inspectNext).toThrow(/prior hotfix tag.*verified/i);

  git(remote, 'tag', '-d', hotfixTag);
  expect(inspectNext).toThrow(/prior hotfix tag.*verified/i);
  expect(() => inspectRemoteRelease({ ...release, priorHotfixTags: [] }, { cwd })).toThrow(/prior hotfix tags/i);
});
