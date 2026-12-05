import { isIPv6 } from 'node:net';

// Distribution image references restrict the separators allowed inside repository components.
const repositoryComponent = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const hostLabel = '[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?';
const registry = new RegExp(`^(?:${hostLabel}(?:\\.${hostLabel})*|\\[([a-fA-F0-9:]+)\\])(?::([0-9]+))?$`);

export const isImageRepositoryComponent = (component: string) => repositoryComponent.test(component);

export const imageRepositoryPathForPackage = (packageName: string) => packageName.replace(/^@/, '');

export const isImageDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);

export const isImageRegistryHost = (host: string) => {
  const match = registry.exec(host);
  // Buildx and Crane both recognize localhost and registry hosts containing a dot or colon.
  if (!match || (host !== 'localhost' && !/[.:]/.test(host))) return false;
  const [, ipv6, port] = match;
  return (ipv6 === undefined || isIPv6(ipv6)) && (port === undefined || (Number(port) >= 1 && Number(port) <= 65535));
};

export const isImageRepository = (repository: string) => {
  const [host, ...parts] = repository.split('/');
  return (
    isImageRegistryHost(host) &&
    parts.length > 0 &&
    parts.join('/').length <= 255 &&
    parts.every(isImageRepositoryComponent)
  );
};
