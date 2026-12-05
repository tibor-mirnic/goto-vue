import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const [tool, ...args] = process.argv.slice(2);
const { REHEARSAL_MODE: mode, REHEARSAL_TRACE: trace, REHEARSAL_API_REFERENCE: apiReference } = process.env;
const publication = mode?.startsWith('stable-') || mode?.startsWith('hotfix-');
const log = (event: string) => appendFileSync(trace!, `${event}\n`);
const run = (args: string[], capture?: 'stdout' | 'all') =>
  spawnSync(tool, args, {
    env: { ...process.env, PATH: process.env.REHEARSAL_REAL_PATH },
    stdio: [
      tool === 'git' ? 'inherit' : 'ignore',
      capture ? 'pipe' : 'inherit',
      capture === 'all' ? 'pipe' : 'inherit'
    ],
    maxBuffer: 16 * 1024 * 1024
  });
const interrupt = (reason: string) => {
  console.error(reason);
  process.exit(86);
};

const gitCommand = () => {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '-c' || arg === '-C') index++;
    else if (!arg.startsWith('-')) return arg;
  }
};

if (tool === 'git' && publication) {
  const command = gitCommand();
  if (command === 'push' || command === 'commit-tree' || command === 'update-ref') log(command);
  if (command === 'push' && mode === 'stable-lost-push-interrupted-alias') {
    const result = run(args, 'all');
    if (result.error) throw result.error;
    if (result.status === 0) {
      log('lost push response');
      interrupt('Rehearsal discarded the successful push response.');
    }
    process.stderr.write(result.stderr);
    process.exit(result.status ?? 1);
  }
}
if (tool === 'docker' && args[0] === 'buildx' && args[1] === 'build') {
  const app = basename(dirname(args[args.indexOf('--file') + 1]));
  log(`build ${app}`);
  if (mode === 'second-build' && app === 'nuxt') interrupt('Rehearsal stopped the second build.');
}
if (tool === 'crane' && args[0] === 'tag') {
  const app = basename(args[1].split('@')[0]);
  const selector = args[2];
  log(publication ? `tag ${app} ${selector}` : `tag ${app}`);
  if (mode === 'interrupted-tag' && app === 'nuxt-app') interrupt('Rehearsal interrupted the tag write.');
  if (
    (mode === 'stable-lost-push-interrupted-alias' && app === 'nuxt-app' && selector === '0.1.0') ||
    (mode === 'hotfix-interrupted-alias' && selector.endsWith('-hotfix.1'))
  ) {
    interrupt('Rehearsal interrupted the version alias write.');
  }
}
if (tool === 'crane' && args[0] === 'manifest' && mode === 'digest-mismatch' && args[1].includes('/vite-app:')) {
  const result = run(args, 'stdout');
  if (result.status === 0) {
    const alreadyVerified = readFileSync(trace!, 'utf8').includes('resolve vite-app\n');
    log('resolve vite-app');
    if (alreadyVerified) {
      log('mismatch vite-app');
      const other = run(['manifest', apiReference!], 'stdout');
      if (other.error) throw other.error;
      process.stdout.write(other.stdout);
      process.exitCode = other.status ?? 1;
    } else {
      process.stdout.write(result.stdout);
    }
  } else {
    process.exitCode = result.status ?? 1;
  }
} else {
  const result = run(args);
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
