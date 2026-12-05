import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { readPublishedRelease } from '../../../deploy/publishedRelease.ts';
import { env, root, run, sha256 } from './publicationHarness.ts';
import { waitFor } from './runtime.ts';

const services = ['api', 'nuxt'] as const;
const colors = ['indigo', 'harbor blue'];
const palette = '/api/palettes/aurora';
const composeEnv = { ...env, API_IMAGE: undefined, NUXT_IMAGE: undefined, NUXT_PORT: undefined };
const manifestScript = [
  'cd "$1"',
  'test -f index.html',
  'test -z "$(find . ! -type d ! -type f -print)"',
  'printf "%s\\n" "$2"',
  'find . -type f -exec sha256sum -- {} + | LC_ALL=C sort'
].join('\n');

const request = async (origin: string, path: string) => {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(origin + path, { signal: AbortSignal.timeout(2000) });
      const body = Buffer.from(await response.arrayBuffer());
      if (response.status < 500 || attempt === 29) return { status: response.status, body };
    } catch (error) {
      if (attempt === 29) throw error;
    }
    await setTimeout(500);
  }
};

export const rehearseDelivery = async (stablePath: string, hotfixPath: string, evidence: string, fixture: string) => {
  const record = (name: string, value: unknown) =>
    writeFileSync(join(evidence, name), `${JSON.stringify(value, null, 2)}\n`);
  const trace = join(evidence, 'delivery-commands.log');
  const command = (tool: string, args: string[]) => {
    appendFileSync(trace, `${JSON.stringify([tool, ...args])}\n`);
    const result = run(tool, args, root, composeEnv);
    if (result.status !== 0) appendFileSync(trace, `${result.stdout}${result.stderr}\n`);
    return result;
  };
  const check = (tool: string, ...args: string[]) => {
    const result = command(tool, args);
    assert.equal(result.status, 0, `${tool} ${args.join(' ')}\n${result.stderr}`);
    return result.stdout.trim();
  };
  const docker = (...args: string[]) => check('docker', ...args);
  const manifest = (directory: string, platform: string) =>
    `${check('bash', '-euo', 'pipefail', '-c', manifestScript, 'vite-manifest', directory, platform)}\n`;
  const completed = (path: string) => {
    const release = readPublishedRelease(path);
    assert.equal(release.status, 'completed');
    assert(release.images.every(({ directory }) => ['apps/api', 'apps/nuxt', 'apps/vite'].includes(directory)));
    return { ...release, publication: readFileSync(path) };
  };
  type Release = ReturnType<typeof completed>;
  const stable = completed(stablePath);
  const hotfix = completed(hotfixPath);
  assert.deepEqual(
    stable.images.map(({ directory }) => directory),
    ['apps/api', 'apps/nuxt', 'apps/vite']
  );
  assert.deepEqual(
    hotfix.images.map(({ directory }) => directory),
    ['apps/vite']
  );
  const prefix = `rehearsal-delivery-${randomUUID().slice(0, 12)}`;
  const nginx = 'nginx:stable-alpine';
  const blocker = `${prefix}-port`;
  const target = (name: string) => {
    const project = `${prefix}-${name}`;
    const server = `${project}-vite`;
    const envFile = join(fixture, `${name}.env`);
    const args = ['compose', '-p', project, '--env-file', envFile, '-f', 'ci-cd/compose.deploy.yaml'];
    const compose = (...more: string[]) => docker(...args, ...more);
    const initialize = (port: string) => {
      const [api, nuxt] = stable.images;
      writeFileSync(envFile, `API_IMAGE=${api.imageReference}\nNUXT_IMAGE=${nuxt.imageReference}\nNUXT_PORT=${port}\n`);
    };
    const service = async (name: (typeof services)[number]) => {
      const container = compose('ps', '-q', name);
      assert(container, `${project} has no running ${name} container`);
      const [state] = JSON.parse(docker('inspect', container));
      const reference = stable.images.find(({ directory }) => directory === `apps/${name}`)!.imageReference;
      const [image] = JSON.parse(docker('image', 'inspect', reference));
      assert(state.State.Running);
      assert.equal(state.Config.Image, reference);
      assert.equal(state.Image, image.Id);
      assert(image.RepoDigests.includes(reference));
      if (name === 'api') {
        const body = await waitFor(docker, container, `http://127.0.0.1:4000${palette}`);
        assert.deepEqual(JSON.parse(body), colors);
        return {
          container,
          reference,
          imageId: state.Image,
          startedAt: state.State.StartedAt,
          palette: JSON.parse(body)
        };
      }
      const origin = `http://${docker('port', container, '3000/tcp')}`;
      assert(state.Config.Env.includes('API_URL=http://api:4000'));
      assert(state.Config.Env.includes('ENABLE_MOCK_API=false'));
      const html = await request(origin, '/palette-ssr');
      assert.equal(html.status, 200);
      assert.deepEqual(
        [...html.body.toString().matchAll(/<li(?:\s[^>]*)?>(indigo|harbor blue)<\/li>/g)].map((match) => match[1]),
        colors
      );
      const proxy = await request(origin, palette);
      assert.equal(proxy.status, 200);
      assert.deepEqual(JSON.parse(proxy.body.toString()), colors);
      writeFileSync(join(evidence, `${project}-nuxt-ssr.html`), html.body);
      return { container, reference, imageId: state.Image, startedAt: state.State.StartedAt, origin, palette: colors };
    };
    return { name, project, server, envFile, args, compose, initialize, service };
  };
  const dev = target('development');
  const prod = target('production');
  const port = (container: string) => docker('port', container, '80/tcp');
  const existing = (name: string) => docker('ps', '-aq', '--filter', `name=^/${name}$`);
  const remove = (name: string) => {
    if (existing(name)) docker('rm', '--force', name);
  };
  const reserveNuxtPort = () => {
    docker('run', '--detach', '--name', blocker, '--publish', '127.0.0.1::80', nginx);
    return port(blocker).split(':').at(-1)!;
  };
  const releaseInput = (release: Release, name: string) => {
    const vite = release.images.find(({ directory }) => directory === 'apps/vite');
    assert(vite);
    const platform = docker('image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', vite.imageReference);
    assert.match(platform, /^linux\/(amd64|arm64)$/);
    const verify = (stage: string) => {
      const directory = join(fixture, `${name}-${stage}`);
      mkdirSync(directory);
      check(
        'bash',
        '-euo',
        'pipefail',
        '-c',
        'crane export --platform "$1" "$2" - | tar -xf - -C "$3" --strip-components=1 dist',
        'export-vite',
        platform,
        vite.imageReference,
        directory
      );
      assert.match(
        readFileSync(join(directory, 'index.html'), 'utf8'),
        name === 'stable' ? /<title>Palettes<\/title>/ : /<title>Palette catalog<\/title>/
      );
      return { directory, manifest: manifest(directory, platform) };
    };
    const artifact = join(evidence, `development-${name}`);
    return { name, release, vite, platform, verify, artifact };
  };
  type Input = ReturnType<typeof releaseInput>;
  const deployStatic = async (
    destination: ReturnType<typeof target>,
    input: Input,
    site: ReturnType<Input['verify']>
  ) => {
    const { server, project } = destination;
    if (!existing(server)) {
      docker('create', '--name', server, '--network', `${project}_default`, '--publish', '127.0.0.1::80', nginx);
      docker('cp', 'ci-cd/distribution/default.conf', `${server}:/etc/nginx/conf.d/default.conf`);
      docker('start', server);
      docker('exec', server, 'mkdir', '-p', '/srv');
    }
    const candidate = `/srv/${input.release.candidateSha}`;
    docker('cp', site.directory, `${server}:${candidate}`);
    const readback = (source: string, stage: string) => {
      const directory = join(fixture, `${destination.name}-${input.name}-${stage}`);
      mkdirSync(directory);
      docker('cp', `${server}:${source}/.`, directory);
      const contents = manifest(directory, input.platform);
      assert.equal(contents, site.manifest);
      writeFileSync(join(evidence, `${destination.name}-${input.name}-${stage}.txt`), contents);
      return contents;
    };
    readback(candidate, 'staged');
    docker(
      'exec',
      server,
      'sh',
      '-eu',
      '-c',
      'ln -s "$1" /srv/next && mv -Tf /srv/next /srv/vite',
      'activate-vite',
      candidate
    );
    const active = readback('/srv/vite', 'active');
    const origin = `http://${port(server)}`;
    const asset = readdirSync(join(site.directory, 'assets'), { withFileTypes: true }).find((entry) => entry.isFile());
    assert(asset);
    const probes = [
      ['/palette', join(site.directory, 'index.html')],
      ['/palette?probe=reload', join(site.directory, 'index.html')],
      [`/assets/${asset.name}`, join(site.directory, 'assets', asset.name)]
    ];
    const routes = [];
    for (const [path, file] of probes) {
      const response = await request(origin, path);
      assert.equal(response.status, 200, path);
      assert.deepEqual(response.body, readFileSync(file), path);
      routes.push({ path, status: response.status, sha256: sha256(response.body) });
    }
    const found = await request(origin, `${palette}?probe=delivery`);
    assert.equal(found.status, 200);
    assert.deepEqual(JSON.parse(found.body.toString()), colors);
    routes.push({ path: `${palette}?probe=delivery`, status: found.status, body: JSON.parse(found.body.toString()) });
    const missingPalette = '/api/palettes/missing?probe=delivery';
    for (const path of [missingPalette, '/assets/absent.txt']) {
      const response = await request(origin, path);
      assert.equal(response.status, 404, path);
      if (path === missingPalette) assert.deepEqual(JSON.parse(response.body.toString()), { error: 'Not found' });
      routes.push({ path, status: response.status, body: response.body.toString() });
    }
    return { active, origin, image: input.vite.imageReference, platform: input.platform, routes };
  };
  const development = async (input: Input) => {
    const vite = await deployStatic(dev, input, input.verify('development'));
    const runtime = await Promise.all(services.map(dev.service));
    mkdirSync(input.artifact);
    writeFileSync(join(input.artifact, 'published-release.json'), input.release.publication, { mode: 0o444 });
    writeFileSync(join(input.artifact, 'vite-site.txt'), vite.active, { mode: 0o444 });
    return { runtime, vite };
  };
  const preflight = (input: Input, approvedCandidate: string, artifact = input.artifact) => {
    assert.equal(approvedCandidate, input.release.candidateSha, 'Manual approval must name the release candidate');
    assert.deepEqual(
      readFileSync(join(artifact, 'published-release.json')),
      input.release.publication,
      'Use development evidence from the same release'
    );
    const verified = readFileSync(join(artifact, 'vite-site.txt'), 'utf8');
    const site = input.verify('production');
    assert.equal(site.manifest, verified, 'Production extraction must match the verified development origin');
    return site;
  };
  const promotion = async (input: Input, approvedCandidate: string) => {
    const site = preflight(input, approvedCandidate);
    if (input.name === 'stable') {
      prod.initialize(reserveNuxtPort());
      remove(blocker);
      prod.compose('up', '-d', '--no-deps', ...services);
    }
    const vite = await deployStatic(prod, input, site);
    assert.equal(vite.active, readFileSync(join(input.artifact, 'vite-site.txt'), 'utf8'));
    return { runtime: await Promise.all(services.map(prod.service)), vite };
  };
  const verifyDelivery = async () => {
    const base = releaseInput(stable, 'stable');
    const patch = releaseInput(hotfix, 'hotfix');
    dev.initialize(reserveNuxtPort());
    dev.compose('up', '-d', '--no-deps', 'api');
    const retained = await dev.service('api');
    const failed = command('docker', [...dev.args, 'up', '-d', '--no-deps', 'nuxt']);
    assert.notEqual(failed.status, 0, 'Nuxt deployment must fail while its port is reserved');
    assert.match(failed.stderr, /port is already allocated|address already in use|failed to bind/i);
    assert.throws(() => preflight(base, stable.candidateSha), /ENOENT/);
    assert.equal(docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${prod.project}`), '');
    assert.equal(existing(prod.server), '');
    record('delivery-partial.json', {
      candidate: stable.candidateSha,
      retained,
      failure: failed.stderr.trim(),
      productionWrites: 0
    });

    remove(blocker);
    dev.compose('up', '-d', '--no-deps', '--force-recreate', 'nuxt');
    const stableDevelopment = await development(base);
    assert.deepEqual(stableDevelopment.runtime[0], retained);
    assert.throws(() => preflight(base, ''), /Manual approval/);
    assert.throws(() => preflight(patch, hotfix.candidateSha, base.artifact), /same release/);
    assert.equal(docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${prod.project}`), '');
    assert.equal(existing(prod.server), '');
    const stableProduction = await promotion(base, stable.candidateSha);
    assert.notEqual(stableDevelopment.runtime[0].container, stableProduction.runtime[0].container);
    assert.notEqual(stableDevelopment.runtime[1].container, stableProduction.runtime[1].container);
    const hotfixDevelopment = await development(patch);
    const hotfixProduction = await promotion(patch, hotfix.candidateSha);
    assert.deepEqual(hotfixDevelopment.runtime, stableDevelopment.runtime);
    assert.deepEqual(hotfixProduction.runtime, stableProduction.runtime);
    assert.notEqual(hotfixDevelopment.vite.active, stableDevelopment.vite.active);
    assert.equal(hotfixDevelopment.vite.origin, stableDevelopment.vite.origin);
    assert.equal(hotfixProduction.vite.origin, stableProduction.vite.origin);
    return {
      stable: { candidateSha: stable.candidateSha, development: stableDevelopment, production: stableProduction },
      hotfix: { candidateSha: hotfix.candidateSha, development: hotfixDevelopment, production: hotfixProduction },
      simulatedManualApproval: [stable.candidateSha, hotfix.candidateSha],
      blockedProduction: ['failed development', 'missing approval', 'different release evidence']
    };
  };
  let result: Awaited<ReturnType<typeof verifyDelivery>>;
  try {
    result = await verifyDelivery();
  } catch (error) {
    writeFileSync(join(evidence, 'delivery-error.log'), `${error instanceof Error ? error.stack : String(error)}\n`);
    throw error;
  } finally {
    for (const name of [blocker, dev.server, prod.server]) remove(name);
    for (const target of [dev, prod]) {
      if (existsSync(target.envFile)) target.compose('down', '--remove-orphans');
    }
  }
  record('delivery.json', result);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
};
