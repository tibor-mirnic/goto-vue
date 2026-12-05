import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import { activateViteSite } from './delivery.ts';

const withOrigin = (run: (origin: string, shell: (script: string, ...args: string[]) => string) => void) => {
  const origin = realpathSync(mkdtempSync(join(tmpdir(), 'goto-vite-origin-')));
  try {
    run(origin, (script, ...args) =>
      execFileSync('sh', ['-eu', '-c', script, 'vite-origin', ...args], { cwd: origin, encoding: 'utf8' }).trim()
    );
  } finally {
    rmSync(origin, { recursive: true, force: true });
  }
};

test('a same-release retry keeps the active directory when its link uses a relative path', () => {
  withOrigin((origin, shell) => {
    const candidate = join(origin, 'release');
    mkdirSync(candidate);
    writeFileSync(join(candidate, 'index.html'), 'Verified site');
    const active = join(origin, 'vite');
    symlinkSync(basename(candidate), active);

    let copied = false;
    activateViteSite(
      shell,
      candidate,
      () => {
        copied = true;
        throw new Error('Unexpected copy over the active release');
      },
      () => readFileSync(join(active, 'index.html'), 'utf8') === 'Verified site'
    );
    expect(copied).toBe(false);
    expect(readFileSync(join(active, 'index.html'), 'utf8')).toBe('Verified site');
  });
});

test('a same-candidate manifest mismatch stages fresh files beside the active tree', () => {
  withOrigin((origin, shell) => {
    const candidate = join(origin, 'release');
    mkdirSync(candidate);
    writeFileSync(join(candidate, 'index.html'), 'Previous platform');
    const active = join(origin, 'vite');
    symlinkSync(candidate, active);

    expect(() =>
      activateViteSite(
        shell,
        candidate,
        (stage) => {
          expect(stage).not.toBe(candidate);
          writeFileSync(join(stage, 'index.html'), 'Next platform');
        },
        () => readFileSync(join(active, 'index.html'), 'utf8') === 'Next platform',
        () => {
          throw new Error('Before switching platforms');
        }
      )
    ).toThrow('Before switching platforms');
    expect(readFileSync(join(active, 'index.html'), 'utf8')).toBe('Previous platform');
  });
});

test('copy and link faults leave the active tree readable and a retry stages fresh content', () => {
  withOrigin((origin, shell) => {
    const previous = join(origin, 'previous');
    const active = join(origin, 'vite');
    const pending = join(origin, 'next');
    const candidate = join(origin, 'release');
    mkdirSync(previous);
    writeFileSync(join(previous, 'index.html'), 'Previous site');
    symlinkSync(previous, active);

    const stages: string[] = [];
    expect(() =>
      activateViteSite(
        shell,
        candidate,
        (stage) => {
          stages.push(stage);
          writeFileSync(join(stage, 'index.html'), 'Partial site');
          throw new Error('Copy fault');
        },
        () => false
      )
    ).toThrow('Copy fault');
    expect(readFileSync(join(active, 'index.html'), 'utf8')).toBe('Previous site');
    expect(existsSync(pending)).toBe(false);

    expect(() =>
      activateViteSite(
        shell,
        candidate,
        (stage) => {
          stages.push(stage);
          writeFileSync(join(stage, 'index.html'), 'Next site', { mode: 0o600 });
          mkdirSync(join(stage, 'assets'), { mode: 0o700 });
          writeFileSync(join(stage, 'assets', 'app.js'), 'Released asset', { mode: 0o600 });
        },
        () => false,
        () => {
          throw new Error('Activation fault');
        }
      )
    ).toThrow('Activation fault');
    expect(readFileSync(join(active, 'index.html'), 'utf8')).toBe('Previous site');
    expect(readFileSync(join(pending, 'index.html'), 'utf8')).toBe('Next site');
    expect(statSync(join(pending, 'assets')).mode & 0o005).toBe(0o005);
    expect(statSync(join(pending, 'assets', 'app.js')).mode & 0o004).toBe(0o004);

    expect(() =>
      activateViteSite(
        shell,
        candidate,
        (stage) => {
          stages.push(stage);
          writeFileSync(join(stage, 'index.html'), 'Next site');
        },
        () => false,
        () => {
          expect(basename(readlinkSync(pending))).toBe(basename(stages[2]));
          throw new Error('Before atomic rename');
        }
      )
    ).toThrow('Before atomic rename');
    expect(new Set(stages).size).toBe(3);
    expect(readFileSync(join(active, 'index.html'), 'utf8')).toBe('Previous site');
  });
});
