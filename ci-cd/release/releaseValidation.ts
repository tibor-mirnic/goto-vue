const invalidLiteralPath = /[\\:*?"<>|\p{Cc}]/u;

export const hasSafePathComponents = (path: string) =>
  path.length <= 4096 &&
  path
    .split('/')
    .every(
      (component) =>
        component.length > 0 &&
        component.trimEnd() === component &&
        !component.endsWith('.') &&
        component.toLowerCase() !== '.git'
    );

export const isRepositoryRelativePath = (path: string) => hasSafePathComponents(path) && !invalidLiteralPath.test(path);

export const packageNamePattern = '(?:@[a-z0-9._-]+/)?[a-z0-9_-][a-z0-9._-]*';
const packageName = new RegExp(`^${packageNamePattern}$`);

export const isReleasePackageName = (value: string) =>
  value.length <= 214 && packageName.test(value) && !value.includes('..') && !value.includes('.lock/');

export const versionPattern = '(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)';

export const formatReleaseTag = (packageName: string, version: string) => `${packageName}-${version}`;

const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export const requireSha = (name: string, sha: string) => {
  if (!fullSha.test(sha)) throw new Error(`Provide a full commit SHA for ${name}. Received ${JSON.stringify(sha)}.`);
};

export const defaultStableBranchRef = 'refs/heads/main';
