import type { Git } from './manifests.ts';

export type GitFile = { mode: string; object: string };

export const readGitTree = (git: Git, sha: string, ...paths: string[]) => {
  const files = new Map<string, GitFile>();
  const scope = paths.length === 0 ? [] : ['--literal-pathspecs'];
  for (const entry of git(...scope, 'ls-tree', '--full-tree', '-rzt', sha, '--', ...paths).split('\0')) {
    if (!entry) continue;
    const separator = entry.indexOf('\t');
    const [mode, , object] = entry.slice(0, separator).split(' ');
    files.set(entry.slice(separator + 1), { mode, object });
  }
  return files;
};

export const isRegularGitFile = ({ mode }: GitFile) => mode === '100644' || mode === '100755';

export const readRegularSourceFile = (git: Git, sha: string, path: string) => {
  const entry = git('--literal-pathspecs', 'ls-tree', '--full-tree', '-z', sha, '--', path).split('\t', 1)[0];
  if (!entry) return undefined;
  const [mode, , object] = entry.split(' ');
  if (!isRegularGitFile({ mode, object })) throw new Error(`${sha}:${path} must be a regular file.`);
  return git('cat-file', 'blob', object);
};
