import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { formatHotfixTagAnnotation, formatReleaseTagAnnotation } from './evidence.ts';
import { requireSha } from './history.ts';
import type { HotfixSelectionOptions, HotfixVersionPlan } from './hotfixPlan.ts';
import { candidateTagRegistry, publishMissingImageTag, verifyImageTagDigest } from './imageRegistry.ts';
import type { Git } from './manifests.ts';
import { verifyPublicationInputs } from './publicationInputs.ts';
import { type PublicationRelease, openPublicationRemote } from './publicationRemote.ts';
import { readReleaseConfig } from './releaseConfig.ts';
import { defaultStableBranchRef, readStableBranchRef } from './stableBranch.ts';

type Options = Parameters<typeof openPublicationRemote>[0] & {
  activeBranches?: HotfixSelectionOptions['activeBranches'];
  // The runner holds its ownership lock across the read and push.
  readCurrentHotfixOwners?: () => HotfixSelectionOptions['activeBranches'];
};
type Release = Omit<PublicationRelease, 'hotfix'> & { hotfix?: HotfixVersionPlan };

const checkHotfixOwner = (
  { packageName, targetVersion, branchRef }: HotfixVersionPlan,
  activeBranches: Options['activeBranches'],
  current = false
) => {
  const owners = activeBranches?.filter(
    (line) => line.packageName === packageName && line.targetVersion === targetVersion
  );
  if (owners?.length !== 1 || owners[0].branchRef !== branchRef) {
    throw new Error(
      `Hotfix publication requires ${branchRef} to be the only ${current ? 'current ' : ''}active branch for ${packageName} ${targetVersion}.`
    );
  }
};

const checkHotfixBinding = (
  { hotfix, sourceSha, candidateSha, gitTags }: Release,
  options: Options,
  git: Git,
  stableRef: string
) => {
  if (!hotfix) return;
  const { branchRef } = hotfix;
  if (!branchRef.startsWith('refs/heads/') || branchRef === stableRef) {
    throw new Error(
      `Hotfix publication requires a separate branch from ${stableRef.slice('refs/heads/'.length)} under refs/heads/.`
    );
  }
  git('check-ref-format', branchRef);
  checkHotfixOwner(hotfix, options.activeBranches);
  if (
    hotfix.status !== 'release' ||
    hotfix.sourceSha !== sourceSha ||
    hotfix.candidateSha !== candidateSha ||
    gitTags.length !== 1 ||
    gitTags[0] !== hotfix.gitTag
  ) {
    throw new Error(
      'Hotfix publication requires the verified source, candidate and version tag for the selected line.'
    );
  }
};

const checkCandidateParent = (git: Git, sourceSha: string, candidateSha: string) => {
  requireSha('source', sourceSha);
  requireSha('candidate', candidateSha);
  if (git('cat-file', '-t', candidateSha).trim() !== 'commit')
    throw new Error(`Publication candidate ${candidateSha} must identify a commit.`);
  const [header] = git('cat-file', 'commit', candidateSha).split('\n\n', 1);
  const lines = header.split('\n');
  const parents = lines.filter((line) => line.startsWith('parent '));
  if (
    parents.length !== 1 ||
    parents[0] !== `parent ${sourceSha}` ||
    git('cat-file', '-t', sourceSha).trim() !== 'commit'
  ) {
    throw new Error(`The publication candidate must have source ${sourceSha} as its sole parent.`);
  }
  if (!lines.some((line) => line.startsWith('committer '))) {
    throw new Error(`Publication candidate ${candidateSha} requires a Git committer identity.`);
  }
};

type RefUpdate = { ref: string; oldSha: string; newSha: string };

const preparePushGuard = (directory: string, updates: readonly RefUpdate[]) => {
  // Leases alone skip up-to-date refs. Require every leased update in this push's actual command set.
  const rows = updates.map(({ ref, oldSha, newSha }) => `${newSha} ${newSha} ${ref} ${oldSha}`);
  rows.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  writeFileSync(join(directory, 'expected'), `${rows.join('\n')}\n`);
  writeFileSync(
    join(directory, 'pre-push'),
    `#!/bin/sh
set -eu
directory=\${0%/*}
cat > "$directory/updates"
LC_ALL=C sort "$directory/updates" > "$directory/sorted"
cmp -s "$directory/expected" "$directory/sorted"
if [ -x "$GOTO_PUBLICATION_PRE_PUSH" ]; then
  export GIT_CONFIG_COUNT="$GOTO_PUBLICATION_CONFIG_COUNT"
  export GIT_CONFIG_PARAMETERS="$GOTO_PUBLICATION_CONFIG_PARAMETERS"
  exec "$GOTO_PUBLICATION_PRE_PUSH" "$GOTO_PUBLICATION_REMOTE" "$GOTO_PUBLICATION_URL" < "$directory/updates"
fi
`,
    { mode: 0o700 }
  );
};

const writeTagUpdates = (
  git: Git,
  directory: string,
  { candidateSha, gitTags, hotfix, images }: PublicationRelease,
  tagger: string
): RefUpdate[] => {
  const file = join(directory, 'tag');
  return gitTags.map((name, index) => {
    const ref = `refs/tags/${name}`;
    git('check-ref-format', ref);
    const annotation = hotfix ? formatHotfixTagAnnotation(images[index]) : formatReleaseTagAnnotation(images[index]);
    // Write the verified annotation without creating a local tag ref.
    writeFileSync(file, `object ${candidateSha}\ntype commit\ntag ${name}\ntagger ${tagger}\n\n${annotation}\n`);
    return {
      ref,
      oldSha: '0'.repeat(candidateSha.length),
      newSha: git('hash-object', '-w', '-t', 'tag', '--', file).trim()
    };
  });
};

const preparePublication = (release: Release, options: Options) => {
  const { sourceSha, candidateSha, gitTags, images } = release;
  if (gitTags.length === 0 || gitTags.length !== images.length || new Set(gitTags).size !== gitTags.length) {
    throw new Error('Publication requires one distinct planned tag for each verified image.');
  }
  const transport = openPublicationRemote(options);
  const { git } = transport;
  checkCandidateParent(git, sourceSha, candidateSha);
  const stableRef = readStableBranchRef(git, sourceSha);
  checkHotfixBinding(release, options, git, stableRef);
  const existing = transport.inspect(release);
  if (existing.status === 'completed') return { ...existing, status: 'completed' as const, stableRef };
  if (existing.status === 'stale') {
    throw new Error(
      `Remote ${existing.branchRef} moved from ${sourceSha} to ${existing.branchSha}. Replan the release.`
    );
  }
  const { name, email } = readReleaseConfig(git, sourceSha).git.identity;
  const timestamp = git('log', '-1', '--format=%ct', '--no-show-signature', '--no-notes', sourceSha, '--').trim();
  const tagger = `${name} <${email}> ${timestamp} +0000`;
  return {
    status: 'fresh' as const,
    stableRef,
    push: () => {
      if (release.hotfix) {
        if (!options.readCurrentHotfixOwners) {
          throw new Error('Fresh hotfix publication requires current protected ownership from --hotfix-owners.');
        }
        checkHotfixOwner(release.hotfix, options.readCurrentHotfixOwners(), true);
      }
      return pushRelease(release, existing.branchRef, tagger, transport);
    }
  };
};

const pushRelease = (
  release: Release,
  branchRef: string,
  tagger: string,
  { git, address, remote, pushUrl, withTransportEnvironment, inspect }: ReturnType<typeof openPublicationRemote>
) => {
  const { sourceSha, candidateSha } = release;
  const directory = mkdtempSync(join(tmpdir(), 'goto-publication-push-'));
  try {
    const updates = [
      { ref: branchRef, oldSha: sourceSha, newSha: candidateSha },
      ...writeTagUpdates(git, directory, release, tagger)
    ];
    preparePushGuard(directory, updates);
    const runLocalHook = git('config', '--type=bool', '--default', 'true', '--get', 'hook.pre-push.enabled').trim();
    const push = withTransportEnvironment({
      GOTO_PUBLICATION_HOOKS: directory,
      GOTO_PUBLICATION_PRE_PUSH:
        runLocalHook === 'true'
          ? git('rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push').trimEnd()
          : '',
      GOTO_PUBLICATION_REMOTE: remote,
      GOTO_PUBLICATION_URL: pushUrl,
      GOTO_PUBLICATION_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT ?? '0',
      GOTO_PUBLICATION_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS ?? ''
    });
    let pushError: unknown;
    try {
      push(
        'push the atomic release refs',
        '--config-env=core.hooksPath=GOTO_PUBLICATION_HOOKS',
        '-c',
        'hook.pre-push.enabled=true',
        '-c',
        'push.pushOption=',
        'push',
        '--atomic',
        '--no-follow-tags',
        '--recurse-submodules=no',
        '--no-signed',
        ...updates.map(({ ref, oldSha }) => `--force-with-lease=${ref}:${oldSha}`),
        '--',
        address,
        ...updates.map(({ ref, newSha }) => `${newSha}:${ref}`)
      );
    } catch (error) {
      pushError = error;
    }
    const current = inspect(release);
    if (current.status === 'completed') return { ...current, status: 'completed' as const };
    if (current.status === 'stale') {
      throw new Error(
        `Remote ${current.branchRef} moved from ${sourceSha} to ${current.branchSha}. Replan the release.`,
        {
          cause: pushError
        }
      );
    }
    throw new Error(`Git did not confirm atomic publication of candidate ${candidateSha} on ${current.branchRef}.`, {
      cause: pushError
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

export const publishRelease = (release: Release, options: Options) => {
  const publication = preparePublication(release, options);
  if (publication.status === 'fresh') return publication.push();
  const { status, branchSha, branchRef } = publication;
  return { status, branchSha, branchRef };
};

type ReleaseWithAliasesOptions = Parameters<typeof verifyPublicationInputs>[2] &
  Pick<Options, 'remote' | 'readCurrentHotfixOwners'>;
type Stage = 'publication inputs' | 'Git publication' | 'image version aliases' | 'final published image verification';
type ReportProgress = (state: 'Starting' | 'Completed', stage: Stage, packageNames?: readonly string[]) => void;

const resolveVersionAlias = async (
  { repository, version, digest }: { repository: string; version: string; digest: string },
  digestDescription: string
) => {
  const observed = await candidateTagRegistry.resolve(repository, version);
  if (observed !== undefined && observed !== digest) {
    throw new Error(`The existing tag digest ${observed} conflicts with ${digestDescription} ${digest}.`);
  }
  return observed;
};

// Require immutable version tags or an authorized writer that serializes each alias across attempts.
export const publishReleaseWithAliases = async (
  preparationJson: string,
  imageJson: string,
  options: ReleaseWithAliasesOptions,
  report?: ReportProgress
) => {
  report?.('Starting', 'publication inputs');
  const release = await verifyPublicationInputs(preparationJson, imageJson, options);
  if (release.status === 'no-release') {
    report?.('Completed', 'publication inputs');
    return release;
  }

  const { sourceSha, candidateSha, gitTags } = release;
  const images = release.images.map((image, index) => {
    const { repository, version } = image;
    if (!/^\w[\w.-]{0,127}$/.test(version)) {
      throw new Error(`Version ${version} for ${image.packageName} cannot be used as an image version tag.`);
    }
    return { ...image, gitTag: gitTags[index], versionAlias: `${repository}:${version}` };
  });
  const names = images.map(({ packageName }) => packageName);
  report?.('Completed', 'publication inputs', names);

  const { cwd, remote, hotfix, readCurrentHotfixOwners } = options;
  report?.('Starting', 'Git publication', names);
  const publication = preparePublication(release, {
    cwd,
    remote,
    activeBranches: hotfix?.activeBranches,
    readCurrentHotfixOwners
  });
  if (publication.status === 'fresh') {
    for (const image of images) {
      try {
        await resolveVersionAlias(image, 'the verified digest');
      } catch (error) {
        throw new Error(`Could not preflight image version alias ${image.versionAlias}. ${String(error)}`, {
          cause: error
        });
      }
    }
    publication.push();
  }
  report?.('Completed', 'Git publication', names);

  report?.('Starting', 'image version aliases', names);
  for (const image of images) {
    const { repository, version, digest, versionAlias } = image;
    try {
      const observed = await resolveVersionAlias(image, "Git's verified digest");
      if (observed === undefined) {
        await publishMissingImageTag(candidateTagRegistry, { repository, tag: version, digest });
      }
    } catch (error) {
      throw new Error(`Could not publish image version alias ${versionAlias}. ${String(error)}`, { cause: error });
    }
  }
  report?.('Completed', 'image version aliases', names);

  report?.('Starting', 'final published image verification', names);
  for (const { repository, candidateTag, version, digest } of images) {
    for (const tag of [candidateTag, version]) {
      try {
        await verifyImageTagDigest(candidateTagRegistry, { repository, tag, digest });
      } catch (error) {
        throw new Error(`Could not verify published image tag ${repository}:${tag}. ${String(error)}`, {
          cause: error
        });
      }
    }
  }
  report?.('Completed', 'final published image verification', names);
  return {
    status: 'completed' as const,
    sourceSha,
    candidateSha,
    ...(publication.stableRef !== defaultStableBranchRef && { stableRef: publication.stableRef }),
    ...(release.registryNamespace && { registryNamespace: release.registryNamespace }),
    ...(release.hotfix && { hotfix: release.hotfix }),
    images
  };
};
