import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { versionPattern } from './manifests.ts';
import { formatReleaseFiles } from './releaseTools.ts';
import type { AppVersionPlan } from './versions.ts';

export const checkChangelogFile = (cwd: string, path: string, expected: boolean) => {
  const file = lstatSync(join(cwd, path), { throwIfNoEntry: false });
  if (expected ? !file?.isFile() || (file.mode & 0o100) !== 0 : file) {
    const requirement = expected ? 'a non-executable regular file' : 'absent';
    throw new Error(`${path} must be ${requirement}.`);
  }
};

export const readCandidateChangelog = (cwd: string, path: string) => {
  checkChangelogFile(cwd, path, true);
  return readFileSync(join(cwd, path));
};

const versionTitle = new RegExp(`^${versionPattern}(?:[-+][0-9a-z.+-]+)?$`, 'i');

const readVersionHeadings = (markdown: string) => {
  const headings: { version: string; index: number }[] = [];
  let fence: string | undefined;
  let inComment = false;
  for (const { 0: line, index } of markdown.matchAll(/^.+$/gm)) {
    if (!fence && (inComment || /^ {0,3}<!--/.test(line))) {
      inComment = !line.includes('-->');
      continue;
    }
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      const [, delimiter, info] = marker;
      if (!fence && (delimiter.startsWith('~') || !info.includes('`'))) fence = delimiter;
      else if (fence && delimiter.startsWith(fence) && !info.trim()) fence = undefined;
    } else if (!fence && line.startsWith('## ')) {
      const version = line.slice(3);
      if (versionTitle.test(version)) headings.push({ version, index });
    }
  }
  return headings;
};

export const checkCandidateChangelog = async (
  cwd: string,
  env: NodeJS.ProcessEnv,
  path: string,
  previous: string | undefined,
  { packageName, proposedVersion }: AppVersionPlan,
  formattedChangelog: Buffer
) => {
  const bytes = readCandidateChangelog(cwd, path);
  const content = bytes.toString('utf8').replaceAll('\r\n', '\n').replace(/\n+$/, '');
  const headings = readVersionHeadings(content);
  const [heading, duplicate] = headings.filter(({ version }) => version === proposedVersion);
  if (!heading || duplicate) {
    throw new Error(`${path} must contain exactly one entry for ${packageName} ${proposedVersion}.`);
  }

  const formatted = await formatReleaseFiles(cwd, env, [`--stdin-filepath=${path}`], previous || `# ${packageName}\n`);
  const original = formatted.replaceAll('\r\n', '\n');
  // Changesets inserts before the first version heading, or after the first line in an unversioned changelog.
  const olderHeading = original.match(/^#{1,6}[ \t]+\d+\.\d+/m);
  const insertion = olderHeading?.index ?? original.split('\n', 1)[0].length;
  const preamble = original.slice(0, insertion).replace(/\n+$/, '');
  const history = original.slice(insertion).replace(/^\n+|\n+$/g, '');
  const before = content.slice(0, heading.index).replace(/\n+$/, '');
  const historyStart = content.length - history.length;
  if (before !== preamble || (history && (historyStart <= heading.index || !content.endsWith(`\n\n${history}`)))) {
    throw new Error(`${path} must preserve its existing content and place the new entry before older versions.`);
  }
  const unplanned = headings.find(({ index }) => index > heading.index && index < historyStart);
  if (unplanned) throw new Error(`${path} contains an unplanned version entry ${unplanned.version}.`);
  if (!bytes.equals(formattedChangelog)) throw new Error(`${path} changed after changelog formatting.`);
};
