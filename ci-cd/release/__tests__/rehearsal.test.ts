import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, test } from 'vite-plus/test';

const entry = fileURLToPath(new URL('./rehearsal/run.ts', import.meta.url));

test.each(['images', 'stable', 'hotfix', 'delivery', 'smoke'])(
  'the %s rehearsal rejects a non-loopback registry before writing evidence',
  (scenario) => {
    const evidence = mkdtempSync(join(tmpdir(), 'goto-release-rehearsal-test-'));
    try {
      const result = spawnSync(
        process.execPath,
        [
          entry,
          ...(scenario === 'images' ? [] : ['--scenario', scenario]),
          '--registry',
          'registry.example.com:5000',
          '--builder',
          'unused',
          '--evidence-dir',
          evidence
        ],
        { encoding: 'utf8' }
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Use --registry 127.0.0.1:<port>');
      expect(result.stdout).toBe('');
      expect(readdirSync(evidence)).toEqual([]);
    } finally {
      rmSync(evidence, { recursive: true, force: true });
    }
  }
);

test('a pinned rehearsal rejects --revision before writing evidence', () => {
  const evidence = mkdtempSync(join(tmpdir(), 'goto-release-rehearsal-test-'));
  try {
    const result = spawnSync(
      process.execPath,
      [
        entry,
        '--scenario',
        'stable',
        '--revision',
        'HEAD',
        '--registry',
        '127.0.0.1:5000',
        '--builder',
        'unused',
        '--evidence-dir',
        evidence
      ],
      { encoding: 'utf8' }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--revision requires --scenario smoke.');
    expect(result.stdout).toBe('');
    expect(readdirSync(evidence)).toEqual([]);
  } finally {
    rmSync(evidence, { recursive: true, force: true });
  }
});
