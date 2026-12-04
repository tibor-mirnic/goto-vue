import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import changelog from '@changesets/cli/changelog';

import { releaseChangesetId } from './changesets.ts';
import type { Git } from './manifests.ts';
import { runReleaseTool } from './releaseTools.ts';
import type { AppVersionPlan } from './versions.ts';

export const checkChangelogFile = (cwd: string, path: string, expected: boolean) => {
  const file = lstatSync(join(cwd, path), { throwIfNoEntry: false });
  if (expected ? !file?.isFile() || (file.mode & 0o100) !== 0 : file) {
    const requirement = expected ? 'a non-executable regular file' : 'absent';
    throw new Error(`${path} must be ${requirement}.`);
  }
};

const bumpTitles = { major: 'Major Changes', minor: 'Minor Changes', patch: 'Patch Changes' };

export const checkCandidateChangelog = async (
  cwd: string,
  env: NodeJS.ProcessEnv,
  git: Git,
  sourceSha: string,
  path: string,
  previous: string | undefined,
  { packageName, proposedVersion, bump, contributions }: AppVersionPlan
) => {
  // Changesets adds a short SHA when the generated path previously appeared in Git.
  const id = releaseChangesetId(packageName);
  const commit = git(
    '--literal-pathspecs',
    'log',
    '--diff-filter=AC',
    '--follow',
    '-1',
    '--format=%H',
    sourceSha,
    '--',
    `.changeset/${id}.md`
  ).trim();
  const releaseLine = await changelog.getReleaseLine(
    {
      id,
      commit: commit || undefined,
      releases: [{ name: packageName, type: bump }],
      summary: contributions.map(({ subject }) => subject).join('\n\n')
    },
    bump,
    null
  );
  const format = (input: string) =>
    runReleaseTool(cwd, env, 'Vite+ formatter', ['fmt', `--stdin-filepath=${path}`], input);
  const section = `## ${proposedVersion}\n\n### ${bumpTitles[bump]}\n\n${releaseLine}\n`;
  const history = previous || `# ${packageName}\n`;
  const [expected, original] = await Promise.all([format(section), format(history)]);

  const content = readFileSync(join(cwd, path), 'utf8');
  const parts = `\n${content}`.split(`\n${expected.trimEnd()}\n`);
  if (parts.length !== 2) {
    throw new Error(
      `${path} must contain the planned ${bump} release notes for ${packageName} ${proposedVersion} once.`
    );
  }
  const [before, after] = parts;
  const restored = [before.slice(1).replace(/\n+$/, ''), after.replace(/^\n+|\n+$/g, '')].filter(Boolean).join('\n\n');
  if (restored !== original.replace(/\n+$/, '') || /^#{1,6}\s+\d+\.\d+/m.test(before)) {
    throw new Error(`${path} must preserve its existing content and place the new entry before older versions.`);
  }
};
