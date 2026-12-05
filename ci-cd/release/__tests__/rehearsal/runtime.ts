import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

type Docker = (...args: string[]) => string;

export const waitFor = async (docker: Docker, container: string, url: string) => {
  const request = [
    'const response = await fetch(process.argv[1], { signal: AbortSignal.timeout(2000) });',
    'if (!response.ok) throw new Error(`HTTP ${response.status}`);',
    'process.stdout.write(await response.text());'
  ].join('\n');
  let failure: unknown;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      return docker('exec', container, 'node', '--input-type=module', '-e', request, url);
    } catch (error) {
      failure = error;
      await setTimeout(1000);
    }
  }
  throw new Error(`Timed out fetching ${url} from ${container}. ${String(failure)}`, { cause: failure });
};

export const verifyRuntimeImages = async (docker: Docker, images: string[], network: string, evidence: string) => {
  const [api, nuxt, vite] = images;
  console.error('Pulling and inspecting the verified images.');
  const pulls = images.map((image) => ({ image, output: docker('pull', image) }));
  writeFileSync(join(evidence, 'docker-pulls.json'), `${JSON.stringify(pulls, null, 2)}\n`);

  docker('network', 'create', network);
  const containers: string[] = [];
  try {
    const start = (...args: string[]) => {
      const id = docker('run', '--pull=never', '--detach', '--network', network, ...args);
      containers.push(id);
      return id;
    };
    const apiContainer = start('--network-alias=api', api);
    const nuxtContainer = start('--env=API_URL=http://api:4000', '--env=ENABLE_MOCK_API=false', nuxt);
    const hono = await waitFor(docker, apiContainer, 'http://127.0.0.1:4000/api/palettes/aurora');
    assert.deepEqual(JSON.parse(hono), ['indigo', 'harbor blue']);
    writeFileSync(join(evidence, 'hono.json'), `${hono}\n`);

    const json = await waitFor(docker, nuxtContainer, 'http://127.0.0.1:3000/api/palette-ssr?name=aurora');
    assert.deepEqual(JSON.parse(json), { palette: 'aurora', colors: ['indigo', 'harbor blue'] });
    writeFileSync(join(evidence, 'nuxt.json'), `${json}\n`);
    const html = await waitFor(docker, nuxtContainer, 'http://127.0.0.1:3000/palette-ssr');
    const colors = Array.from(html.matchAll(/<li(?:\s[^>]*)?>(indigo|harbor blue)<\/li>/g), ([, color]) => color);
    assert.deepEqual(colors, ['indigo', 'harbor blue']);
    writeFileSync(join(evidence, 'nuxt-ssr.html'), html);

    const artifact = docker('create', '--pull=never', vite, '/unused');
    containers.push(artifact);
    const index = join(evidence, 'vite-index.html');
    docker('cp', `${artifact}:/dist/index.html`, index);
    assert.match(readFileSync(index, 'utf8'), /<title>Palettes<\/title>/);
  } finally {
    try {
      if (containers.length) docker('rm', '--force', ...containers);
    } finally {
      docker('network', 'rm', network);
    }
  }
};
