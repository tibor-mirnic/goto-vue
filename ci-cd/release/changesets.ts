import { closeSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ReleasePlan } from './plan.ts';

export const releaseChangesetId = (packageName: string) => `release-${encodeURIComponent(packageName)}`;

export const writeReleaseChangesets = ({
  plan,
  preparationDir,
  onCreate
}: {
  plan: ReleasePlan;
  preparationDir: string;
  onCreate?: (path: string) => void;
}) => {
  if (plan.status === 'no-release') return;

  const pending: { path: string; content: Buffer }[] = [];
  for (const { packageName, bump, contributions } of plan.apps) {
    if (bump === null) continue;

    const path = join(preparationDir, '.changeset', `${releaseChangesetId(packageName)}.md`);
    const summary = contributions.map(({ subject }) => subject).join('\n\n');
    const content = Buffer.from(`---\n${JSON.stringify(packageName)}: ${bump}\n---\n\n${summary}\n`);
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (!existing) pending.push({ path, content });
    else if (!existing.isFile() || !readFileSync(path).equals(content)) {
      throw new Error(`Changeset input conflicts with the existing file at ${path}.`);
    }
  }

  for (const { path, content } of pending) {
    const file = openSync(path, 'wx');
    try {
      onCreate?.(path);
      writeFileSync(file, content);
    } finally {
      closeSync(file);
    }
  }
};
