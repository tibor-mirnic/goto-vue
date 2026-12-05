import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import { formatReleaseCommit, formatReleaseTagAnnotation } from '../evidence.ts';
import { createHotfixReleasePlan } from '../hotfixPlan.ts';
import { publishRelease } from '../publication.ts';

const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const git = (directory: string, ...args: string[]) =>
  execFileSync(realGit, ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: directory,
    encoding: 'utf8',
    env: {
      ...gitEnvironment,
      GIT_AUTHOR_NAME: 'Release Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.test',
      GIT_AUTHOR_DATE: '@1700000000 +0000',
      GIT_COMMITTER_NAME: 'Goto Release',
      GIT_COMMITTER_EMAIL: 'release@goto-vue.invalid',
      GIT_COMMITTER_DATE: '@1700000000 +0000'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  }).trimEnd();

const mainRef = 'refs/heads/main';
const gitTags = ['@sample/api-1.0.0', '@sample/web-1.0.0'];
const images = [
  { repository: 'registry.example.test/team/api', digest: `sha256:${'a'.repeat(64)}` },
  { repository: 'registry.example.test/team/web', digest: `sha256:${'b'.repeat(64)}` }
];
let fixture: string;
let cwd: string;
let remote: string;
let sourceSha: string;
let candidateSha: string;
let tree: string;

const commit = (directory: string, message: string, ...parents: string[]) =>
  git(directory, 'commit-tree', tree, '-m', message, ...parents.flatMap((parent) => ['-p', parent]));

const publish = () => publishRelease({ sourceSha, candidateSha, gitTags, images }, { cwd });
const remoteRefs = () => git(remote, 'show-ref');
const assertPublished = () => {
  expect(git(remote, 'rev-parse', mainRef)).toBe(candidateSha);
  for (const [index, tag] of gitTags.entries()) {
    const ref = `refs/tags/${tag}`;
    const annotation = git(remote, 'cat-file', 'tag', ref);
    expect(annotation).toContain(`object ${candidateSha}\ntype commit\ntag ${tag}\n`);
    expect(annotation.split('\n\n')[1]).toBe(formatReleaseTagAnnotation(images[index]));
  }
};

const installRemoteHook = (name: string, script: string) => {
  const directory = join(fixture, 'remote-hooks');
  mkdirSync(directory, { recursive: true });
  git(remote, 'config', 'core.hooksPath', directory);
  writeFileSync(join(directory, name), `#!/bin/sh\nset -eu\n${script}\n`, { mode: 0o700 });
};

const installLocalHook = (script: string) => {
  const directory = join(fixture, 'local-hooks');
  mkdirSync(directory);
  git(cwd, 'config', 'core.hooksPath', directory);
  writeFileSync(join(directory, 'pre-push'), `#!/bin/sh\nset -eu\n${script}\n`, { mode: 0o700 });
  vi.stubEnv('FIXTURE_GIT', realGit);
};

const interceptPush = (script: string) => {
  const bin = join(fixture, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
set -eu
for argument do
  if [ "$argument" = push ]; then
    ${script}
    break
  fi
done
exec "$FIXTURE_GIT" "$@"
`,
    { mode: 0o700 }
  );
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  vi.stubEnv('FIXTURE_GIT', realGit);
  vi.stubEnv('FIXTURE_REMOTE', remote);
};

beforeEach(() => {
  fixture = mkdtempSync(join(tmpdir(), 'release-publication-'));
  cwd = join(fixture, 'checkout');
  remote = join(fixture, 'publication.git');
  mkdirSync(cwd);
  git(cwd, 'init', '-q', '-b', 'main');
  tree = git(cwd, 'write-tree');
  sourceSha = commit(cwd, 'fix: handle an empty example');
  candidateSha = commit(cwd, 'chore: release 2 apps', sourceSha);
  git(cwd, 'update-ref', mainRef, sourceSha);
  git(cwd, 'update-ref', 'refs/heads/candidate', candidateSha);
  git(fixture, 'clone', '--bare', '--no-hardlinks', cwd, remote);
  git(remote, 'update-ref', '-d', 'refs/heads/candidate');
  git(cwd, 'remote', 'add', 'origin', '../publication.git');
  git(cwd, 'update-ref', 'refs/remotes/origin/main', sourceSha);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(fixture, { recursive: true, force: true });
});

test('advances main and publishes all annotated tags in one atomic push without updating local refs', () => {
  const localRefs = git(cwd, 'show-ref');
  const config = readFileSync(join(cwd, '.git/config'), 'utf8');

  expect(publish()).toMatchObject({ status: 'completed', branchRef: mainRef, branchSha: candidateSha });

  assertPublished();
  expect(git(cwd, 'show-ref')).toBe(localRefs);
  expect(readFileSync(join(cwd, '.git/config'), 'utf8')).toBe(config);
});

test('publishes the selected stable branch with the source identity and preserves its tags on retry', () => {
  const mainSha = sourceSha;
  const branchRef = 'refs/heads/releases/stable';
  const write = (path: string, content: object) => {
    mkdirSync(join(cwd, path.split('/')[0]), { recursive: true });
    writeFileSync(join(cwd, path), JSON.stringify(content));
  };
  write('.changeset/config.json', { baseBranch: 'releases/stable' });
  write('ci-cd/release.yaml', { schemaVersion: 1, git: { identity: { name: 'Sample CI', email: 'ci@example.test' } } });
  git(cwd, 'add', '.changeset/config.json', 'ci-cd/release.yaml');
  tree = git(cwd, 'write-tree');
  sourceSha = commit(cwd, 'ci: configure stable publication', mainSha);
  candidateSha = commit(cwd, 'chore: release 2 apps', sourceSha);
  git(cwd, 'push', 'origin', `${sourceSha}:${branchRef}`);
  write('ci-cd/release.yaml', {
    schemaVersion: 1,
    git: { identity: { name: 'Changed CI', email: 'ci@example.test' } }
  });

  expect(publish()).toMatchObject({ status: 'completed', branchRef, branchSha: candidateSha });
  expect(git(remote, 'rev-parse', mainRef)).toBe(mainSha);
  const refs = remoteRefs();
  for (const tag of gitTags) {
    expect(git(remote, 'cat-file', 'tag', `refs/tags/${tag}`)).toContain(
      'tagger Sample CI <ci@example.test> 1700000000 +0000'
    );
  }
  expect(publish()).toMatchObject({ status: 'completed', branchRef, branchSha: candidateSha });
  expect(remoteRefs()).toBe(refs);
});

test('rejects a candidate whose sole parent is not the leased source', () => {
  const previous = remoteRefs();
  candidateSha = commit(cwd, 'merge: combine two histories', sourceSha, commit(cwd, 'fix: other input', sourceSha));

  expect(publish).toThrow(/sole parent/i);
  expect(remoteRefs()).toBe(previous);
});

test.each([true, false])('rejects a partial branch update when configured hooks are enabled = %s', (hooksEnabled) => {
  git(cwd, 'config', 'hook.pre-push.enabled', String(hooksEnabled));
  interceptPush(`"$FIXTURE_GIT" --git-dir="$FIXTURE_REMOTE" update-ref ${mainRef} ${candidateSha}`);

  expect(publish).toThrow();
  expect(remoteRefs()).toBe(`${candidateSha} ${mainRef}`);
});

test('does not advance the branch if an identical tag appears before the push advertisement', () => {
  const ref = `refs/tags/${gitTags[0]}`;
  git(remote, 'tag', '--no-sign', '-a', gitTags[0], '-m', formatReleaseTagAnnotation(images[0]), candidateSha);
  const tagSha = git(remote, 'rev-parse', ref);
  git(remote, 'update-ref', '-d', ref);
  interceptPush(`"$FIXTURE_GIT" --git-dir="$FIXTURE_REMOTE" update-ref '${ref}' ${tagSha}`);

  expect(publish).toThrow();
  expect(remoteRefs()).toBe(`${sourceSha} ${mainRef}\n${tagSha} ${ref}`);
});

test.each(['pre-receive', 'update'])('leaves all refs unchanged when the %s hook rejects a planned tag', (name) => {
  const previous = remoteRefs();
  const ref = `refs/tags/${gitTags[1]}`;
  installRemoteHook(
    name,
    name === 'pre-receive'
      ? `while read -r old new name; do [ "$name" != '${ref}' ] || exit 1; done`
      : `[ "$1" != '${ref}' ]`
  );

  expect(publish).toThrow(/atomic/i);
  expect(remoteRefs()).toBe(previous);
});

test('leaves all refs unchanged when the server disables atomic push', () => {
  const previous = remoteRefs();
  git(remote, 'config', 'receive.advertiseAtomic', 'false');

  expect(publish).toThrow(/atomic/i);
  expect(remoteRefs()).toBe(previous);
});

test('reports a stale source when a user pushes after the publication obtains its leases', () => {
  const userSha = commit(cwd, 'fix: handle another example', sourceSha);
  installLocalHook(`"$FIXTURE_GIT" push --no-verify origin ${userSha}:${mainRef}`);

  expect(publish).toThrow(/replan/i);
  expect(remoteRefs()).toBe(`${userSha} ${mainRef}`);
});

test('preserves exactly one stable candidate and its full tag set when two candidates race', () => {
  const winningSha = commit(cwd, 'chore: release another candidate', sourceSha);
  const winnerRefs = gitTags.map((tag, index) => {
    git(cwd, 'tag', '--no-sign', '-a', tag, '-m', formatReleaseTagAnnotation(images[index]), winningSha);
    return `refs/tags/${tag}`;
  });
  installLocalHook(`"$FIXTURE_GIT" push --no-verify --atomic origin ${winningSha}:${mainRef} ${winnerRefs.join(' ')}`);

  expect(publish).toThrow(/candidate.*first-parent/);
  expect(git(remote, 'rev-parse', mainRef)).toBe(winningSha);
  for (const ref of winnerRefs) {
    expect(git(remote, 'rev-parse', ref)).toBe(git(cwd, 'rev-parse', ref));
    expect(git(remote, 'rev-parse', `${ref}^{}`)).toBe(winningSha);
  }
  expect(remoteRefs().split('\n')).toHaveLength(3);
});

test('recognizes a lost success response, then retries after main advances without pushing again', () => {
  const counter = join(fixture, 'push-count');
  vi.stubEnv('FIXTURE_COUNTER', counter);
  interceptPush(`printf 'push\n' >> "$FIXTURE_COUNTER"
    "$FIXTURE_GIT" "$@"
    exit 19`);

  expect(publish()).toEqual({ status: 'completed', branchRef: mainRef, branchSha: candidateSha });
  assertPublished();
  const tags = git(remote, 'show-ref', '--tags');
  const newTip = commit(remote, 'fix: handle another example', candidateSha);
  git(remote, 'update-ref', mainRef, newTip);

  expect(publish()).toEqual({ status: 'completed', branchRef: mainRef, branchSha: newTip });
  expect(git(remote, 'show-ref', '--tags')).toBe(tags);
  expect(readFileSync(counter, 'utf8')).toBe('push\n');
});

test('requires the full remote tag set after a successful push response', () => {
  const ref = `refs/tags/${gitTags[1]}`;
  interceptPush(`"$FIXTURE_GIT" "$@"
    "$FIXTURE_GIT" --git-dir="$FIXTURE_REMOTE" update-ref -d '${ref}'
    exit 0`);

  expect(publish).toThrow(/missing planned tag/);
  expect(git(remote, 'rev-parse', mainRef)).toBe(candidateSha);
  expect(remoteRefs()).not.toContain(ref);
});

test('checks the configured pre-push hook with the original remote and destination', () => {
  const previous = remoteRefs();
  const notice = join(fixture, 'hook-arguments');
  vi.stubEnv('FIXTURE_HOOK_ARGUMENTS', notice);
  installLocalHook(`printf '%s\n' "$@" > "$FIXTURE_HOOK_ARGUMENTS"
    exit 1`);

  expect(publish).toThrow(/atomic/i);
  expect(remoteRefs()).toBe(previous);
  expect(readFileSync(notice, 'utf8')).toBe('origin\n../publication.git\n');
});

test('publishes exactly its planned refs to the push destination despite configured broad push settings', () => {
  const fetchOnly = join(fixture, 'fetch.git');
  git(fixture, 'clone', '--bare', '--no-hardlinks', remote, fetchOnly);
  const previous = git(fetchOnly, 'show-ref');
  git(cwd, 'remote', 'set-url', 'origin', '../fetch.git');
  git(cwd, 'remote', 'set-url', '--push', 'origin', '../publication.git');
  git(cwd, 'tag', '--no-sign', '-a', 'unrelated', '-m', 'Other annotated tag', candidateSha);
  git(cwd, 'branch', 'unrelated', sourceSha);
  git(cwd, 'config', 'push.followTags', 'true');
  git(cwd, 'config', 'push.pushOption', 'ci.skip');
  git(cwd, 'config', 'remote.origin.mirror', 'true');
  git(cwd, 'config', 'remote.origin.push', 'refs/heads/*:refs/heads/*');

  expect(publish()).toMatchObject({ status: 'completed' });
  assertPublished();
  expect(git(fetchOnly, 'show-ref')).toBe(previous);
  expect(remoteRefs().split('\n')).toHaveLength(3);
});

const setUpHotfix = () => {
  const packageName = '@sample/web';
  const branchRef = 'refs/heads/customer-recovery';
  const contenderRef = 'refs/heads/maintenance/blue-team';
  const baseVersion = '1.0.0';
  const targetVersion = '1.0.1';
  const baseTag = `${packageName}-${baseVersion}`;
  const setVersion = (version: string) => {
    writeFileSync(join(cwd, 'apps/web/package.json'), JSON.stringify({ name: packageName, version }));
  };
  const commitAll = (message: string) => {
    git(cwd, 'add', '.');
    git(cwd, 'commit', '--no-gpg-sign', '-qm', message);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  const releaseCommit = (version: string) =>
    formatReleaseCommit([{ packageName, proposedVersion: version }]).releaseCommitMessage;

  git(cwd, 'switch', '-q', 'main');
  mkdirSync(join(cwd, 'apps/web'), { recursive: true });
  setVersion('0.0.0');
  commitAll('feat: add the example web app');
  setVersion(baseVersion);
  const baseSha = commitAll(releaseCommit(baseVersion));
  git(cwd, 'tag', '--no-sign', '-a', baseTag, '-m', formatReleaseTagAnnotation(images[1]), baseSha);
  git(cwd, 'switch', '-qc', branchRef.slice('refs/heads/'.length));
  writeFileSync(join(cwd, 'apps/web/index.ts'), '// Handle an empty response\n');
  const sourceSha = commitAll('fix: handle empty responses');
  git(cwd, 'update-ref', contenderRef, sourceSha);
  git(cwd, 'push', 'origin', mainRef, branchRef, contenderRef, `refs/tags/${baseTag}`);
  git(cwd, 'switch', '-q', '--detach', sourceSha);

  const owner = (branchRef: string) => ({ packageName, targetVersion, branchRef });
  const hotfix = (branchRef: string) => {
    const plan = createHotfixReleasePlan({
      cwd,
      selection: { baseTag, branchRef, sourceSha },
      activeBranches: [owner(branchRef)]
    });
    if (plan.status !== 'release') throw new Error('Expected a hotfix to release.');
    return plan;
  };
  const selected = hotfix(branchRef);
  const contender = hotfix(contenderRef);
  setVersion(selected.version);
  const candidateSha = commitAll(releaseCommit(selected.version));
  const release = { sourceSha, candidateSha, gitTags: [selected.gitTag], images: [images[1]] };
  return {
    baseSha,
    selected,
    contender,
    release,
    owner,
    publishOn: (plan: typeof selected) =>
      publishRelease(
        { ...release, hotfix: { ...plan, candidateSha } },
        {
          cwd,
          activeBranches: [owner(plan.branchRef)],
          readCurrentHotfixOwners: () => [owner(plan.branchRef)]
        }
      )
  };
};

test('requires exactly one independently bound hotfix branch before attempting publication', () => {
  const { selected, contender, release, owner } = setUpHotfix();
  const previous = remoteRefs();
  const prepared = { ...release, hotfix: { ...selected, candidateSha: release.candidateSha } };

  expect(() => publishRelease(prepared, { cwd })).toThrow(/only active branch/);
  expect(() => publishRelease(prepared, { cwd, activeBranches: [owner(contender.branchRef)] })).toThrow(
    /only active branch/
  );
  expect(() =>
    publishRelease(prepared, { cwd, activeBranches: [owner(selected.branchRef), owner(contender.branchRef)] })
  ).toThrow(/only active branch/);
  expect(() =>
    publishRelease(
      { ...prepared, hotfix: { ...prepared.hotfix, branchRef: mainRef } },
      { cwd, activeBranches: [owner(mainRef)] }
    )
  ).toThrow(/separate branch from main/);
  expect(remoteRefs()).toBe(previous);
});

test.each([true, false])(
  'keeps the stable refs and advances only the winning hotfix branch when identical candidates race (advertised = %s)',
  (advertised) => {
    const { baseSha, selected, contender, release, publishOn } = setUpHotfix();
    const gitTag = selected.gitTag;
    const tagRef = `refs/tags/${gitTag}`;
    const baseRef = `refs/tags/${selected.baseTag}`;
    git(
      cwd,
      'tag',
      '--no-sign',
      '-a',
      gitTag,
      '-m',
      `${formatReleaseTagAnnotation(images[1])}\nHotfix-Impact-Policy: 2`,
      release.candidateSha
    );
    const push = `"$FIXTURE_GIT" push --no-verify --atomic origin ${release.candidateSha}:${contender.branchRef} '${tagRef}'`;
    if (advertised) installLocalHook(push);
    else interceptPush(push);

    expect(() => publishOn(selected)).toThrow(/candidate.*first-parent/);
    expect(git(remote, 'rev-parse', mainRef)).toBe(baseSha);
    expect(git(remote, 'rev-parse', baseRef)).toBe(selected.baseTagSha);
    expect(git(remote, 'rev-parse', selected.branchRef)).toBe(release.sourceSha);
    expect(git(remote, 'rev-parse', contender.branchRef)).toBe(release.candidateSha);
    expect(git(remote, 'rev-parse', tagRef)).toBe(git(cwd, 'rev-parse', tagRef));
    const refs = remoteRefs();
    expect(publishOn(contender)).toMatchObject({ status: 'completed', branchRef: contender.branchRef });
    expect(remoteRefs()).toBe(refs);
  }
);

test('publishes exactly one version when two hotfix candidates race on the selected branch', () => {
  const { baseSha, selected, release, publishOn } = setUpHotfix();
  const tagRef = `refs/tags/${selected.gitTag}`;
  writeFileSync(join(cwd, 'apps/web/CHANGELOG.md'), '## Fix empty responses\n');
  git(cwd, 'add', 'apps/web/CHANGELOG.md');
  const winningSha = git(
    cwd,
    'commit-tree',
    git(cwd, 'write-tree'),
    '-p',
    release.sourceSha,
    '-m',
    git(cwd, 'show', '-s', '--format=%B', release.candidateSha)
  );
  git(cwd, 'tag', '--no-sign', '-a', selected.gitTag, '-m', formatReleaseTagAnnotation(images[1]), winningSha);
  installLocalHook(`"$FIXTURE_GIT" push --no-verify --atomic origin ${winningSha}:${selected.branchRef} '${tagRef}'`);

  expect(() => publishOn(selected)).toThrow(/candidate.*first-parent/);
  expect(git(remote, 'rev-parse', selected.branchRef)).toBe(winningSha);
  expect(git(remote, 'rev-parse', tagRef)).toBe(git(cwd, 'rev-parse', tagRef));
  expect(git(remote, 'rev-parse', `${tagRef}^{}`)).toBe(winningSha);
  expect(git(remote, 'rev-parse', mainRef)).toBe(baseSha);
  expect(git(remote, 'rev-parse', `refs/tags/${selected.baseTag}`)).toBe(selected.baseTagSha);
});
