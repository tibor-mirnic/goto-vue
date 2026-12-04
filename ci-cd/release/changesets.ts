import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ReleasePlan } from './plan.ts';

export const writeReleaseChangesets = ({ plan, preparationDir }: { plan: ReleasePlan; preparationDir: string }) => {
  if (plan.status === 'no-release') return;

  const pending: { path: string; content: Buffer }[] = [];
  for (const { packageName, bump, contributions } of plan.apps) {
    if (bump === null) continue;

    const filename = `release-${encodeURIComponent(packageName)}.md`;
    const path = join(preparationDir, '.changeset', filename);
    const summary = contributions.map(({ subject }) => subject).join('\n\n');
    const content = Buffer.from(`---\n${JSON.stringify(packageName)}: ${bump}\n---\n\n${summary}\n`);
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (!existing) pending.push({ path, content });
    else if (!existing.isFile() || !readFileSync(path).equals(content)) {
      throw new Error(`Changeset input conflicts with the existing file at ${path}.`);
    }
  }

  for (const { path, content } of pending) {
    writeFileSync(path, content, { flag: 'wx' });
  }
};
