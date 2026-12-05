import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const requireFormatter = (cwd: string) => {
  const executable = join(cwd, 'node_modules/vite-plus/bin/vp');
  if (!existsSync(executable)) {
    throw new Error(
      'The Vite+ formatter is unavailable in the release workspace. Complete dependency installation before release.'
    );
  }
  return executable;
};

export const runReleaseTool = async (
  cwd: string,
  env: NodeJS.ProcessEnv,
  command: readonly string[],
  input?: string
) => {
  try {
    const child = exec(process.execPath, command, {
      cwd,
      env: {
        ...env,
        NODE_DISABLE_COMPILE_CACHE: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_OPTIONAL_LOCKS: '0'
      },
      maxBuffer: 64 * 1024 * 1024
    });
    // The command may stop before reading all input. Its exit status supplies the diagnostic.
    child.child.stdin?.on('error', () => {}).end(input);
    const { stdout } = await child;
    return stdout;
  } catch (error) {
    const output =
      error instanceof Error && 'stdout' in error && 'stderr' in error
        ? [error.stdout, error.stderr].filter(Boolean).join('\n').trim()
        : '';
    throw new Error(`Command failed: ${[process.execPath, ...command].join(' ')}.\n${output || String(error)}`, {
      cause: error
    });
  }
};

export const formatReleaseFiles = (cwd: string, env: NodeJS.ProcessEnv, args: readonly string[], input?: string) =>
  runReleaseTool(cwd, env, [requireFormatter(cwd), 'fmt', ...args], input);
