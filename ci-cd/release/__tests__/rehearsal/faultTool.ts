import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const [tool, ...args] = process.argv.slice(2);
const { REHEARSAL_MODE: mode, REHEARSAL_TRACE: trace, REHEARSAL_API_REFERENCE: apiReference } = process.env;
const log = (event: string) => appendFileSync(trace!, `${event}\n`);
const run = (args: string[], capture = false) =>
  spawnSync(tool, args, {
    env: { ...process.env, PATH: process.env.REHEARSAL_REAL_PATH },
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
    maxBuffer: 16 * 1024 * 1024
  });
const interrupt = (reason: string) => {
  console.error(reason);
  process.exit(86);
};

if (tool === 'docker' && args[0] === 'buildx' && args[1] === 'build') {
  const app = basename(dirname(args[args.indexOf('--file') + 1]));
  log(`build ${app}`);
  if (mode === 'second-build' && app === 'nuxt') interrupt('Rehearsal stopped the second build.');
}
if (tool === 'crane' && args[0] === 'tag') {
  const app = basename(args[1].split('@')[0]);
  log(`tag ${app}`);
  if (mode === 'interrupted-tag' && app === 'nuxt-app') interrupt('Rehearsal interrupted the tag write.');
}
if (tool === 'crane' && args[0] === 'manifest' && mode === 'digest-mismatch' && args[1].includes('/vite-app:')) {
  const result = run(args, true);
  if (result.status === 0) {
    const alreadyVerified = readFileSync(trace!, 'utf8').includes('resolve vite-app\n');
    log('resolve vite-app');
    if (alreadyVerified) {
      log('mismatch vite-app');
      const other = run(['manifest', apiReference!], true);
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
