import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { readPublishedRelease } from '../../../deploy/publishedRelease.ts';
import { type PublishedImage, initializeDevelopmentState, runDevelopmentDelivery } from './development.ts';
import { env, root, run, sha256 } from './publicationHarness.ts';
import { waitFor } from './runtime.ts';

const services = ['api', 'nuxt'] as const;
const appDirectories = new Map([
  ['@goto/api', 'apps/api'],
  ['@goto/nuxt-app', 'apps/nuxt'],
  ['@goto/vite-app', 'apps/vite']
]);
const colors = ['indigo', 'harbor blue'];
const palette = '/api/palettes/aurora';
const composeEnv = { ...env, API_IMAGE: undefined, NUXT_IMAGE: undefined, NUXT_PORT: undefined };
const manifestScript = [
  'cd "$1"',
  'test -z "$(find . ! -type d ! -type f -print)"',
  'printf "%s\\n" "$2"',
  'find . -type f -exec sha256sum -- {} + | LC_ALL=C sort'
].join('\n');

export const activateViteSite = (
  shell: (script: string, ...args: string[]) => string,
  candidate: string,
  copyAndVerify: (stage: string) => void,
  verifyActive: () => boolean,
  beforeActivation?: () => void
) => {
  const active = shell('readlink -f vite || true');
  if ((active === candidate || active.startsWith(`${candidate}.`)) && verifyActive()) return;
  const stage = shell('mktemp -d "$1.XXXXXX"', candidate);
  copyAndVerify(stage);
  shell('chmod -R a+rX "$1"\nrm -f next\nln -s "$1" next', stage);
  beforeActivation?.();
  shell('mv -Tf next vite');
};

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
  const manifest = (directory: string, platform: string) => {
    const result = command('bash', ['-euo', 'pipefail', '-c', manifestScript, 'vite-manifest', directory, platform]);
    assert.equal(result.status, 0, `Vite manifest failed for ${directory}\n${result.stderr}`);
    return result.stdout;
  };
  const completed = (path: string) => {
    const release = readPublishedRelease(path);
    assert.equal(release.status, 'completed');
    assert(release.images.every(({ packageName, directory }) => appDirectories.get(packageName) === directory));
    return { ...release, path, publication: readFileSync(path) };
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
    const writeEnv = (contents: string) => {
      const stage = `${envFile}.next`;
      writeFileSync(stage, contents);
      renameSync(stage, envFile);
    };
    const initialize = (port: string) => {
      const [api, nuxt] = stable.images;
      writeEnv(`API_IMAGE=${api.imageReference}\nNUXT_IMAGE=${nuxt.imageReference}\nNUXT_PORT=${port}\n`);
    };
    const service = async (
      name: (typeof services)[number],
      reference = stable.images.find(({ directory }) => directory === `apps/${name}`)!.imageReference
    ) => {
      const container = compose('ps', '-q', name);
      assert(container, `${project} has no running ${name} container`);
      const [state] = JSON.parse(docker('inspect', container));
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
    return {
      name,
      project,
      server,
      envFile,
      compose,
      initialize,
      writeEnv,
      service,
      stateDirectory: join(fixture, name)
    };
  };
  const dev = target('development');
  const delayed = target('delayed-development');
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
  const freeNuxtPort = () => {
    const port = reserveNuxtPort();
    remove(blocker);
    return port;
  };
  const releaseInput = (release: Release, name: string) => {
    const vite = release.images.find(({ directory }) => directory === 'apps/vite');
    const platform = vite
      ? docker('image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', vite.imageReference)
      : undefined;
    if (platform) assert.match(platform, /^linux\/(amd64|arm64)$/);
    const verify = (stage: string) => {
      if (!vite) return undefined;
      assert(platform, 'Vite delivery requires the saved image platform');
      const directory = join(mkdtempSync(join(fixture, `${name}-${stage}-`)), 'site');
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
      return { directory, image: vite.imageReference, platform, manifest: manifest(directory, platform) };
    };
    const artifact = join(evidence, `development-${name}`);
    return { name, release, verify, artifact };
  };
  type Input = ReturnType<typeof releaseInput>;
  type Site = NonNullable<ReturnType<Input['verify']>>;
  type StaticFault = 'copy' | 'activation';
  const deployService = async (
    destination: ReturnType<typeof target>,
    image: PublishedImage,
    nuxtPort: () => string
  ) => {
    const name = services.find((service) => `apps/${service}` === image.directory);
    assert(name);
    if (!existsSync(destination.envFile)) destination.initialize(nuxtPort());
    const contents = readFileSync(destination.envFile, 'utf8');
    const updated = contents.replace(
      new RegExp(`^${name.toUpperCase()}_IMAGE=.*$`, 'm'),
      `${name.toUpperCase()}_IMAGE=${image.imageReference}`
    );
    if (updated !== contents) destination.writeEnv(updated);
    const container = destination.compose('ps', '-q', name);
    const [state] = container ? JSON.parse(docker('inspect', container)) : [];
    if (
      !state?.State.Running ||
      state.Config.Image !== image.imageReference ||
      (name === 'nuxt' && !state.NetworkSettings.Ports?.['3000/tcp']?.length)
    ) {
      destination.compose('up', '-d', '--no-deps', '--force-recreate', name);
    }
    return destination.service(name, image.imageReference);
  };
  const activeSite = (server: string) => docker('exec', server, 'readlink', '-f', '/srv/vite');
  const readback = (server: string, source: string, site: Site, name: string) => {
    const directory = mkdtempSync(join(fixture, `${name}-`));
    docker('cp', `${server}:${source}/.`, directory);
    const contents = manifest(directory, site.platform);
    if (contents === site.manifest) writeFileSync(join(evidence, `${name}.txt`), contents);
    return contents;
  };
  const staticRoutes = async (origin: string, site: Site) => {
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
    return routes;
  };
  const deployStatic = async (
    destination: ReturnType<typeof target>,
    input: Input,
    site: Site,
    fault?: StaticFault
  ) => {
    const { server, project } = destination;
    if (!existing(server)) {
      docker('create', '--name', server, '--network', `${project}_default`, '--publish', '127.0.0.1::80', nginx);
    }
    if (docker('inspect', '--format', '{{.State.Running}}', server) !== 'true') {
      docker('cp', 'ci-cd/distribution/default.conf', `${server}:/etc/nginx/conf.d/default.conf`);
      docker('start', server);
    }
    const name = `${destination.name}-${input.name}`;
    const shell = (script: string, ...args: string[]) =>
      docker('exec', server, 'sh', '-eu', '-c', `mkdir -p /srv\ncd /srv\n${script}`, 'activate-vite', ...args);
    activateViteSite(
      shell,
      `/srv/${input.release.candidateSha}`,
      (stage) => {
        if (fault === 'copy') {
          docker('cp', join(site.directory, 'index.html'), `${server}:${stage}/index.html`);
          shell('test -s "$1/index.html"\ntest ! -e "$1/assets"', stage);
          throw new Error('Interrupted Vite staging after copying index.html');
        }
        docker('cp', `${site.directory}/.`, `${server}:${stage}`);
        assert.equal(readback(server, stage, site, `${name}-staged`), site.manifest);
      },
      () => readback(server, '/srv/vite', site, `${name}-active`) === site.manifest,
      () => {
        if (fault === 'activation') throw new Error('Interrupted Vite activation after creating the temporary link');
      }
    );
    const active = readback(server, '/srv/vite', site, `${name}-active`);
    assert.equal(active, site.manifest);
    const origin = `http://${port(server)}`;
    const routes = await staticRoutes(origin, site);
    return { active, directory: activeSite(server), origin, image: site.image, platform: site.platform, routes };
  };
  const development = async (
    destination: typeof dev,
    input: Input,
    nuxtPort = freeNuxtPort,
    options?: { beforeDelivery?: (image: PublishedImage) => void; staticFault?: StaticFault }
  ) => {
    const artifact = join(evidence, `${destination.name}-${input.name}`);
    const runtime: Awaited<ReturnType<typeof deployService>>[] = [];
    let vite: Awaited<ReturnType<typeof deployStatic>> | undefined;
    const outcome = await runDevelopmentDelivery({
      publicationPath: input.release.path,
      stateDirectory: destination.stateDirectory,
      accepts: ({ packageName, directory }) => appDirectories.get(packageName) === directory,
      deliver: async (image) => {
        options?.beforeDelivery?.(image);
        if (image.directory === 'apps/vite') {
          const site = input.verify(destination.name);
          assert(site);
          vite = await deployStatic(destination, input, site, options?.staticFault);
        } else {
          runtime.push(await deployService(destination, image, nuxtPort));
        }
      },
      saveEvidence: () => {
        if (existsSync(artifact)) {
          assert.deepEqual(readFileSync(join(artifact, 'published-release.json')), input.release.publication);
          if (vite) assert.equal(readFileSync(join(artifact, 'vite-site.txt'), 'utf8'), vite.active);
          else assert(!existsSync(join(artifact, 'vite-site.txt')));
          return;
        }
        const staged = mkdtempSync(join(evidence, '.development-evidence-'));
        try {
          writeFileSync(join(staged, 'published-release.json'), input.release.publication, { mode: 0o444 });
          if (vite) writeFileSync(join(staged, 'vite-site.txt'), vite.active, { mode: 0o444 });
          renameSync(staged, artifact);
        } finally {
          rmSync(staged, { recursive: true, force: true });
        }
      }
    });
    return { ...outcome, runtime, vite };
  };
  const preflight = (input: Input, approvedCandidate: string, artifact = input.artifact) => {
    assert.equal(approvedCandidate, input.release.candidateSha, 'Manual approval must name the release candidate');
    assert.deepEqual(
      readFileSync(join(artifact, 'published-release.json')),
      input.release.publication,
      'Use development evidence from the same release'
    );
    const site = input.verify('production');
    const verified = join(artifact, 'vite-site.txt');
    if (site) {
      assert.equal(
        site.manifest,
        readFileSync(verified, 'utf8'),
        'Production extraction must match the verified development origin'
      );
    } else {
      assert(!existsSync(verified));
    }
    return site;
  };
  const promotion = async (input: Input, approvedCandidate: string) => {
    const site = preflight(input, approvedCandidate);
    for (const image of input.release.images) {
      if (image.directory !== 'apps/vite') await deployService(prod, image, freeNuxtPort);
    }
    let vite: Awaited<ReturnType<typeof deployStatic>> | undefined;
    if (site) {
      vite = await deployStatic(prod, input, site);
      assert.equal(vite.active, readFileSync(join(input.artifact, 'vite-site.txt'), 'utf8'));
    }
    return { runtime: await Promise.all(services.map((name) => prod.service(name))), vite };
  };
  const verifyDelivery = async () => {
    const base = releaseInput(stable, 'stable');
    const patch = releaseInput(hotfix, 'hotfix');
    for (const destination of [dev, delayed]) initializeDevelopmentState(destination.stateDirectory);
    const nuxtPort = reserveNuxtPort();
    const failure = /port is already allocated|address already in use|failed to bind/i;
    await assert.rejects(
      development(dev, base, () => nuxtPort),
      failure
    );
    const retained = await dev.service('api');
    assert.throws(() => preflight(base, stable.candidateSha), /ENOENT/);
    assert.equal(docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${prod.project}`), '');
    assert.equal(existing(prod.server), '');
    record('delivery-partial.json', {
      candidate: stable.candidateSha,
      retained,
      failure: 'Nuxt port reserved during the selected stable delivery',
      productionWrites: 0
    });

    remove(blocker);
    const stableDevelopment = await development(dev, base);
    assert.equal(stableDevelopment.status, 'verified');
    assert.deepEqual(stableDevelopment.runtime[0], retained);
    assert.throws(() => preflight(base, ''), /Manual approval/);
    assert.throws(() => preflight(patch, hotfix.candidateSha, base.artifact), /same release/);
    assert.equal(docker('ps', '-aq', '--filter', `label=com.docker.compose.project=${prod.project}`), '');
    assert.equal(existing(prod.server), '');
    const immutableBaseEvidence = readFileSync(join(base.artifact, 'published-release.json'));
    const previousSite = base.verify('interruption-check');
    const nextSite = patch.verify('interruption-check');
    const previousDeployment = stableDevelopment.vite;
    assert(previousSite && nextSite && previousDeployment);
    const verifyPreviousSite = async (fault: StaticFault) => {
      const directory = activeSite(dev.server);
      assert.equal(directory, previousDeployment.directory);
      assert(!existsSync(patch.artifact));
      const active = readback(dev.server, '/srv/vite', previousSite, `development-stable-after-${fault}-fault`);
      assert.equal(active, previousSite.manifest);
      const routes = await staticRoutes(previousDeployment.origin, previousSite);
      return { directory, active, routes };
    };
    await assert.rejects(development(dev, patch, freeNuxtPort, { staticFault: 'copy' }), /Interrupted Vite staging/);
    docker('exec', dev.server, 'test', '!', '-L', '/srv/next');
    const copyFault = await verifyPreviousSite('copy');
    await assert.rejects(
      development(dev, patch, freeNuxtPort, { staticFault: 'activation' }),
      /Interrupted Vite activation/
    );
    const pending = docker('exec', dev.server, 'readlink', '/srv/next');
    assert(pending.startsWith(`/srv/${hotfix.candidateSha}.`));
    assert.equal(
      readback(dev.server, pending, nextSite, 'development-hotfix-after-activation-fault'),
      nextSite.manifest
    );
    const activationFault = { pending, ...(await verifyPreviousSite('activation')) };

    const hotfixDevelopment = await development(dev, patch);
    assert.equal(hotfixDevelopment.status, 'verified');
    assert(hotfixDevelopment.vite);
    assert.equal(hotfixDevelopment.vite.image, nextSite.image);
    assert.equal(hotfixDevelopment.vite.platform, nextSite.platform);
    assert.equal(hotfixDevelopment.vite.active, nextSite.manifest);
    assert.notEqual(hotfixDevelopment.vite.directory, pending);
    docker('exec', dev.server, 'test', '!', '-e', '/srv/next');
    docker('exec', dev.server, 'test', '!', '-L', '/srv/next');
    const repeatedHotfix = await development(dev, patch);
    assert.equal(repeatedHotfix.status, 'verified');
    assert.deepEqual(repeatedHotfix.vite, hotfixDevelopment.vite);
    record('delivery-vite-retries.json', {
      image: nextSite.image,
      platform: nextSite.platform,
      copyFault,
      activationFault,
      recovered: hotfixDevelopment.vite,
      repeatedRetry: repeatedHotfix.vite
    });
    assert.deepEqual(await Promise.all(services.map((name) => dev.service(name))), stableDevelopment.runtime);
    const supersededBase = await development(dev, base);
    assert.equal(supersededBase.status, 'partially-superseded');
    assert.deepEqual(supersededBase.superseded, ['@goto/vite-app']);
    assert.deepEqual(readFileSync(join(base.artifact, 'published-release.json')), immutableBaseEvidence);
    const stableProduction = await promotion(base, stable.candidateSha);
    assert.notEqual(stableDevelopment.runtime[0].container, stableProduction.runtime[0].container);
    assert.notEqual(stableDevelopment.runtime[1].container, stableProduction.runtime[1].container);
    const hotfixProduction = await promotion(patch, hotfix.candidateSha);
    assert.deepEqual(hotfixProduction.runtime, stableProduction.runtime);
    assert(stableDevelopment.vite && hotfixDevelopment.vite && stableProduction.vite && hotfixProduction.vite);
    assert.notEqual(hotfixDevelopment.vite.active, stableDevelopment.vite.active);
    assert.equal(hotfixDevelopment.vite.origin, stableDevelopment.vite.origin);
    assert.equal(hotfixProduction.vite.origin, stableProduction.vite.origin);

    await assert.rejects(
      development(delayed, patch, freeNuxtPort, {
        beforeDelivery: () => {
          throw new Error('Interrupted hotfix before its first target write');
        }
      }),
      /Interrupted hotfix/
    );
    assert.equal(existing(delayed.server), '');
    assert(!existsSync(join(evidence, 'delayed-development-hotfix')));
    const delayedBase = await development(delayed, base);
    assert.equal(delayedBase.status, 'partially-superseded');
    assert.deepEqual(delayedBase.verified, ['@goto/api', '@goto/nuxt-app']);
    assert.deepEqual(delayedBase.superseded, ['@goto/vite-app']);
    assert.equal(existing(delayed.server), '');
    assert(!existsSync(join(evidence, 'delayed-development-stable')));
    const resumedHotfix = await development(delayed, patch);
    assert.equal(resumedHotfix.status, 'verified');
    assert.equal(resumedHotfix.vite?.image, hotfixDevelopment.vite.image);
    assert.equal(resumedHotfix.vite?.active, hotfixDevelopment.vite.active);
    const repeatedBase = await development(delayed, base);
    assert.equal(repeatedBase.status, 'partially-superseded');
    assert.deepEqual(repeatedBase.runtime, delayedBase.runtime);
    assert(docker('exec', delayed.server, 'readlink', '/srv/vite').startsWith(`/srv/${hotfix.candidateSha}.`));
    assert(!existsSync(join(evidence, 'delayed-development-stable')));
    return {
      stable: { candidateSha: stable.candidateSha, development: stableDevelopment, production: stableProduction },
      hotfix: { candidateSha: hotfix.candidateSha, development: hotfixDevelopment, production: hotfixProduction },
      supersession: { supersededBase, delayedBase, resumedHotfix, repeatedBase },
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
    for (const name of [blocker, dev.server, delayed.server, prod.server]) remove(name);
    for (const target of [dev, delayed, prod]) {
      if (existsSync(target.envFile)) target.compose('down', '--remove-orphans');
    }
  }
  record('delivery.json', result);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
};
