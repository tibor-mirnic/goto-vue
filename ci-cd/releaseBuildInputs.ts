import { posix } from 'node:path';

import type { Workspace, WorkspacePackage } from './releaseWorkspace.ts';

export const vueTypeTool = 'tooling/vueTsc.cjs';

const vueBuildTasks = ['declarations', 'vue:typecheck'];

export const usesVueTypeTool = (workspace: Workspace, { directory, manifest }: WorkspacePackage) => {
  const build = manifest.scripts?.build ?? '';
  const tool = posix.relative(directory, vueTypeTool);
  if (build.includes(tool)) return true;

  const config = workspace.readFile(`${directory}/vite.config.ts`) ?? '';
  // Vite+ builds can reach configured tasks through dependsOn chains.
  if (config.includes(tool)) return true;
  return vueBuildTasks.some((task) => build.includes(`run ${task}`) && manifest.scripts?.[task]?.includes(tool));
};
