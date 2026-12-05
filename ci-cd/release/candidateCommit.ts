import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { type CandidateFiles, checkCandidateWorktree, type readCandidateApps } from './candidateTree.ts';
import { formatReleaseCommit, formatReleaseTag } from './evidence.ts';
import { gitIn } from './history.ts';
import type { HotfixVersionPlan } from './hotfixPlan.ts';
import type { Git } from './manifests.ts';
import type { ReleasePlan } from './plan.ts';
import { readReleaseConfig } from './releaseConfig.ts';

export const readCheckoutRef = (git: Git) => {
  const ref = git('rev-parse', '--symbolic-full-name', '--verify', 'HEAD').trim();
  return ref === 'HEAD' ? ref : git('symbolic-ref', '--no-recurse', 'HEAD').trim();
};

const checkStagedTree = (git: Git, sourceSha: string, tree: string, files: CandidateFiles) => {
  const changes = git(
    'diff-tree',
    '-r',
    '--no-renames',
    '--no-commit-id',
    '--no-relative',
    '--no-abbrev',
    '--ignore-submodules=none',
    '--raw',
    '-z',
    sourceSha,
    tree,
    '--'
  ).split('\0');
  const remaining = new Map(files);
  for (let index = 0; index < changes.length - 1; index += 2) {
    const [, mode, , blob] = changes[index].slice(1).split(' ');
    const path = changes[index + 1];
    const expected = remaining.get(path);
    if (!expected || mode !== expected.mode || blob !== expected.blob) {
      throw new Error(`The staged candidate changed the verified content or mode of ${JSON.stringify(path)}.`);
    }
    remaining.delete(path);
  }
  if (remaining.size) throw new Error(`Missing staged candidate changes to ${[...remaining.keys()].join(', ')}.`);
};

const runHook = (cwd: string, env: NodeJS.ProcessEnv, git: Git, name: 'pre-commit' | 'commit-msg', args: string[]) => {
  const hook = resolve(cwd, git('rev-parse', '--git-path', `hooks/${name}`).replace(/\n$/, ''));
  try {
    accessSync(hook, constants.X_OK);
  } catch (error) {
    if (error instanceof Error && 'code' in error && ['EACCES', 'ENOENT', 'ENOTDIR'].includes(String(error.code))) {
      return;
    }
    throw error;
  }
  const result = spawnSync(hook, args, { cwd, env, encoding: 'utf8' });
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n').trim();
    throw new Error(`The ${name} hook failed.${detail ? `\n${detail}` : ''}`);
  }
};

const checkCommitHooks = (cwd: string, env: NodeJS.ProcessEnv, git: Git, message: string) => {
  const directory = mkdtempSync(join(tmpdir(), 'goto-candidate-message-'));
  try {
    const path = join(directory, 'COMMIT_EDITMSG');
    writeFileSync(path, message);
    runHook(cwd, env, git, 'pre-commit', []);
    runHook(cwd, env, git, 'commit-msg', [path]);
    if (readFileSync(path, 'utf8') !== message)
      throw new Error('The commit hooks changed the planned release message.');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

type Candidate = {
  preparationDir: string;
  env: NodeJS.ProcessEnv;
  plan: Extract<ReleasePlan, { status: 'release' }>;
  candidateApps: ReturnType<typeof readCandidateApps>;
  files: CandidateFiles;
  checkSource: () => string;
  hotfix?: Extract<HotfixVersionPlan, { status: 'release' }>;
};

export const commitCandidate = ({
  preparationDir,
  env,
  plan,
  candidateApps,
  files,
  checkSource,
  hotfix
}: Candidate) => {
  const { sourceSha, releaseCommitSubject, releaseCommitMessage, gitTags } = plan;
  const appPlans = candidateApps.map(({ app }) => app);
  const packageNames = appPlans.map(({ packageName }) => packageName);
  const orderedNames = [...new Set(packageNames)].sort((left, right) => left.localeCompare(right, 'en'));
  const expectedMessage = formatReleaseCommit(appPlans);
  const expectedTags = appPlans.map(({ packageName, proposedVersion }) =>
    formatReleaseTag(packageName, proposedVersion)
  );
  if (
    appPlans.length === 0 ||
    !isDeepStrictEqual(packageNames, orderedNames) ||
    releaseCommitSubject !== expectedMessage.releaseCommitSubject ||
    releaseCommitMessage !== expectedMessage.releaseCommitMessage ||
    !isDeepStrictEqual(gitTags, expectedTags)
  ) {
    throw new Error('The release message and ordered Git tags must match the planned apps and versions.');
  }

  const headRef = checkSource();
  const git = gitIn(preparationDir, env);
  git('-c', 'core.filemode=true', '--literal-pathspecs', 'add', '--', ...files.keys());
  const tree = git('write-tree').trim();
  checkStagedTree(git, sourceSha, tree, files);

  const message = `${releaseCommitMessage}\n`;
  checkCommitHooks(preparationDir, env, git, message);
  if (git('write-tree').trim() !== tree) throw new Error('The commit hooks changed the verified candidate index.');
  checkCandidateWorktree(preparationDir, env, tree, files);

  // Use the verified tree and explicit parent. Derive both timestamps from the planned source for retries.
  const timestamp = git('log', '-1', '--format=%ct', '--no-show-signature', '--no-notes', sourceSha, '--').trim();
  const date = `@${timestamp} +0000`;
  const { name, email } = readReleaseConfig(git, sourceSha).git.identity;
  const commit = gitIn(preparationDir, {
    ...env,
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
    GIT_COMMITTER_DATE: date
  });
  const candidateSha = commit(
    '-c',
    'i18n.commitEncoding=UTF-8',
    'commit-tree',
    '--no-gpg-sign',
    tree,
    '-p',
    sourceSha,
    '-m',
    releaseCommitMessage
  ).trim();
  if (git('cat-file', 'commit', candidateSha).split('\n\n').slice(1).join('\n\n') !== message) {
    throw new Error('The candidate commit did not preserve the planned release message.');
  }
  if (readCheckoutRef(git) !== headRef) {
    throw new Error('The release checkout switched branches during candidate creation.');
  }
  checkSource();
  // Keep the hotfix branch at the verified source for handoff and later publication.
  git(
    'update-ref',
    '--no-deref',
    '-m',
    'release: prepare candidate',
    hotfix ? 'HEAD' : headRef,
    candidateSha,
    sourceSha
  );

  return {
    status: plan.status,
    preparationDir,
    sourceSha,
    candidateSha,
    releaseCommitSubject,
    releaseCommitMessage,
    gitTags,
    ...(hotfix && { hotfix: { ...hotfix, candidateSha } }),
    apps: candidateApps.map(({ app, path }) => ({
      packageName: app.packageName,
      directory: posix.dirname(path),
      version: app.proposedVersion
    }))
  };
};
