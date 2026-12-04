import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

type ReleaseTool = 'Changesets CLI' | 'Vite+ formatter';

export const requireReleaseTool = (cwd: string, tool: ReleaseTool) => {
  const path = tool === 'Changesets CLI' ? '@changesets/cli/bin.js' : 'vite-plus/bin/vp';
  const executable = join(cwd, 'node_modules', path);
  if (!existsSync(executable)) {
    throw new Error(
      `The ${tool} is unavailable in the release workspace. Complete dependency installation before release.`
    );
  }
  return executable;
};

export const runReleaseTool = async (
  cwd: string,
  env: NodeJS.ProcessEnv,
  tool: ReleaseTool,
  args: readonly string[],
  input?: string
) => {
  const command = [requireReleaseTool(cwd, tool), ...args];
  try {
    const child = exec(process.execPath, command, {
      cwd,
      env: {
        ...env,
        NODE_DISABLE_COMPILE_CACHE: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_OPTIONAL_LOCKS: '0',
        // Changesets invokes git diff, which refreshes cached file metadata by default.
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'diff.autoRefreshIndex',
        GIT_CONFIG_VALUE_0: 'false'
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
