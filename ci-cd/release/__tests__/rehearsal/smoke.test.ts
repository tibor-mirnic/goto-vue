import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vite-plus/test';

import { git } from './publicationHarness.ts';
import { rehearseSmoke } from './smoke.ts';

const fixture = vi.hoisted(() => ({ root: '', run: vi.fn() }));
vi.mock('./publicationHarness.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./publicationHarness.ts')>()),
  get root() {
    return fixture.root;
  },
  run: fixture.run
}));

test('smoke creates one shared Dockerfile ignore change and pushes its configured stable branch', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'goto-annotated-smoke-')));
  try {
    const source = join(directory, 'source');
    const evidence = join(directory, 'evidence');
    const rehearsal = join(directory, 'rehearsal');
    for (const path of [source, evidence, rehearsal]) mkdirSync(path);
    fixture.root = source;
    const write = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    git(source, 'init', '-q', '-b', 'delivery', '--template=');
    write(join(source, '.changeset/config.json'), JSON.stringify({ baseBranch: 'delivery' }));
    write(join(source, '.dockerignore'), 'scratch\n');
    write(
      join(source, 'ci-cd/release.yaml'),
      'schemaVersion: 1\napps:\n  include: [services/*]\nimages:\n  dockerfile: build/Containerfile\n'
    );
    write(join(source, 'build/Containerfile'), 'FROM scratch\n');
    for (const name of ['admin', 'api']) {
      write(
        join(source, 'services', name, 'package.json'),
        JSON.stringify({ name: `@demo/${name}`, version: '0.0.0' })
      );
    }
    git(source, 'add', '.');
    git(
      source,
      '-c',
      'user.name=Example',
      '-c',
      'user.email=example@example.invalid',
      'commit',
      '-qm',
      'build: add fixture'
    );
    const revision = git(source, 'rev-parse', 'HEAD');
    fixture.run.mockImplementation((_tool, args: string[], checkout: string) => {
      if (args[0] === 'install') {
        for (const file of ['vp', 'vpx']) write(join(checkout, 'node_modules', '.bin', file), '');
        return { status: 0, stdout: '', stderr: '' };
      }
      const sourceSha = args[args.indexOf('--source-sha') + 1];
      if (sourceSha === revision) {
        return { status: 0, stdout: JSON.stringify({ status: 'no-release', sourceSha, apps: [] }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'stop after creating source' };
    });
    await expect(rehearseSmoke('127.0.0.1:5000', 'example-builder', evidence, rehearsal, revision)).rejects.toThrow(
      /source-plan failed/
    );

    const { sourceChanges, sourceSha } = JSON.parse(readFileSync(join(evidence, 'smoke-revisions.json'), 'utf8'));
    expect(sourceChanges).toEqual(['build/Containerfile.dockerignore']);
    expect(readFileSync(join(rehearsal, 'checkout', sourceChanges[0]), 'utf8')).toBe(
      'scratch\n\n# Example release rehearsal source change\n'
    );
    expect(git(rehearsal, '--git-dir', 'remote.git', 'rev-parse', 'refs/heads/delivery')).toBe(sourceSha);
    expect(existsSync(join(rehearsal, 'remote.git/refs/heads/main'))).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
