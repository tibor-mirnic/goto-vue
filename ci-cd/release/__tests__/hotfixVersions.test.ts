import { expect, test } from 'vite-plus/test';

import { formatReleaseTag } from '../evidence.ts';
import { calculateHotfixVersion, parseHotfixVersion } from '../hotfixVersions.ts';

test('uses the next patch and the shared Git tag spelling for the first hotfix', () => {
  const version = calculateHotfixVersion('1.4.2');

  expect(version).toBe('1.4.3-hotfix.1');
  expect(formatReleaseTag('@sample/backend', version)).toBe('@sample/backend-1.4.3-hotfix.1');
  expect(parseHotfixVersion(version)).toEqual({ targetVersion: '1.4.3', counter: 1 });
});

test.each([
  ['1.4.3-hotfix.1', '1.4.3-hotfix.2'],
  ['1.4.3-hotfix.9', '1.4.3-hotfix.10']
])('increments the published counter in %s to %s', (previousVersion, nextVersion) => {
  expect(calculateHotfixVersion('1.4.2', previousVersion)).toBe(nextVersion);
});

test.each([
  '1.4.3-hotfix.0',
  '1.4.3-hotfix.01',
  '1.4.3-hotfix.-1',
  '1.4.3-hotfix.1.0',
  '1.4.3-hotfix.1+build',
  '1.4.3-rc.1',
  '1.4.3',
  '1.4.03-hotfix.1',
  'v1.4.3-hotfix.1',
  '1.4.3-hotfix.1\n',
  `1.4.3-hotfix.${Number.MAX_SAFE_INTEGER + 1}`,
  `${Number.MAX_SAFE_INTEGER + 1}.4.3-hotfix.1`
])('rejects %j as a hotfix version', (version) => {
  expect(parseHotfixVersion(version)).toBeUndefined();
  expect(() => calculateHotfixVersion('1.4.2', version)).toThrow(
    `Invalid previous hotfix version ${JSON.stringify(version)}`
  );
});

test('rejects a previous hotfix for a different patch target', () => {
  expect(() => calculateHotfixVersion('1.4.2', '1.3.8-hotfix.2')).toThrow('expected patch target 1.4.3');
});

test.each(['1.4.2-hotfix.1', '01.4.2', `${Number.MAX_SAFE_INTEGER + 1}.4.2`])(
  'rejects %j as a stable starting version',
  (version) => {
    expect(() => calculateHotfixVersion(version)).toThrow(`Invalid stable version ${JSON.stringify(version)}`);
  }
);

test('rejects patch and counter arithmetic above the safe integer range', () => {
  const stableVersion = `1.4.${Number.MAX_SAFE_INTEGER}`;
  const previousVersion = `1.4.3-hotfix.${Number.MAX_SAFE_INTEGER}`;

  expect(parseHotfixVersion(previousVersion)).toEqual({ targetVersion: '1.4.3', counter: Number.MAX_SAFE_INTEGER });
  expect(() => calculateHotfixVersion(stableVersion)).toThrow(`Could not increment the patch in ${stableVersion}`);
  expect(() => calculateHotfixVersion('1.4.2', previousVersion)).toThrow(
    `Could not increment the hotfix counter in ${previousVersion}`
  );
});
