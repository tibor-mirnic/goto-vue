# Rehearse a release locally

The rehearsal runs the release preparation and image commands against a disposable Git remote and a local registry. It builds the three app images, checks interrupted releases and retries, and uses the verified digests to run Hono and Nuxt and extract the Vite build.

## Prerequisites

Use a full clone containing `a3c5a95dfc22692e04960dddf78f3c25491848b6` and its first-parent history. The rehearsal runs the release CLI from your working checkout. The fixed source supplies the three app Dockerfiles and, with the original app onboarding baseline, produces version `0.1.0` for all three apps. Use the project’s Node.js and pnpm versions. [Workspace setup](../../README.md#first-checkout)

Use a local Docker engine, Docker Buildx with a `docker-container` builder that can push by digest, `crane` v0.22.1 on `PATH`, and `curl` and `tar`. Allow network access to download public base images and the pinned package dependencies. [Crane v0.22.1 downloads](https://github.com/google/go-containerregistry/releases/tag/v0.22.1) · [Image command and runner prerequisites](pipeline-example.md)

The rehearsal was verified on macOS arm64 with Colima, Docker CLI 29.9.2, Docker Engine 29.5.2 and Buildx 0.38.1. The host workspace used Git 2.56.0, Node.js 26.13.0 and pnpm 12.23.0.

## Run the rehearsal

`registry:3` is the Docker Official Image for Distribution, an OCI registry that stores container images and related artifacts. Publishing its HTTP port on loopback gives the rehearsal an isolated registry without an external account or registry credentials. [Docker Official Image for Distribution](https://hub.docker.com/_/registry)

The host CLI, Docker engine and BuildKit need to reach the registry at the same loopback address. Use a dedicated builder with host networking and an HTTP registry entry for this address. With Colima, the builder shares the Docker VM’s network and Colima forwards the published port to the host. Keep the registry on loopback and run one rehearsal at a time with the registry and builder. [Docker container driver](https://docs.docker.com/build/builders/drivers/docker-container/) · [BuildKit registry configuration](https://docs.docker.com/build/buildkit/toml-configuration/)

From the repository root, install the locked dependencies. Use a local Docker context and choose an unused loopback port and resource names. The example uses `51004` for the published port, the BuildKit configuration and the rehearsal.

```sh
pnpm install --frozen-lockfile

registry=127.0.0.1:51004
registry_name=goto-release-rehearsal-registry
builder=goto-release-rehearsal
context=$(docker context show)
setup_dir=$(mktemp -d "${TMPDIR:-/tmp}/goto-release-setup.XXXXXX")
evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/goto-release-evidence.XXXXXX")

docker run --detach --name "$registry_name" --publish "$registry:5000" registry:3
curl --fail --silent --show-error --retry 5 --retry-connrefused "http://$registry/v2/"

printf '[registry."%s"]\n  http = true\n' "$registry" > "$setup_dir/buildkitd.toml"
docker buildx create --name "$builder" --driver docker-container \
  --driver-opt network=host --buildkitd-config "$setup_dir/buildkitd.toml" \
  --bootstrap "$context"
```

Run the rehearsal with the empty evidence directory outside the checkout. A successful run writes the verified image list as JSON to stdout.

```sh
printf 'Evidence directory %s\n' "$evidence_dir" >&2
pnpm --silent run ci-cd:release:rehearse \
  --registry "$registry" \
  --builder "$builder" \
  --evidence-dir "$evidence_dir"
```

The rehearsal prepares a candidate in a temporary checkout. The image stage archives that commit as its temporary build context, so host dependencies and generated output stay out of the build. The interruption and retry sequence reuses the candidate, registry namespace and receipt directory.

## Read the evidence

`candidate.json` holds the preparation handoff. Each JSON file in `receipts/` is under 1 KiB and records an exported image digest before the image stage attaches the candidate tag. `registry-digests.json` holds the SHA-256 digests computed from the raw registry manifests. `retry.stdout` records the final image list with the `repository` and `digest` for each immutable `repository@digest` reference.

| Attempt           | What the rehearsal checks                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| `second-build`    | Interrupt the Nuxt build after Hono has a receipt and a verified candidate tag.                |
| `interrupted-tag` | Retry the missing Nuxt build, record its digest and interrupt the candidate tag write.         |
| `digest-mismatch` | Publish the missing Nuxt tag, build Vite and supply different bytes during final verification. |
| `retry`           | Verify all three existing candidate tags against their receipts.                               |
| `conflict`        | Reject a conflicting candidate tag in a separate namespace and confirm its stored digest.      |

Each expected failure must return a nonzero exit status and empty stdout. The per-attempt `.stderr.log` and `.tools.log` files record diagnostics and tool calls. The per-attempt `.git.json` files capture the candidate checkout, index and local and remote refs for comparison with `git-before.json`.

`docker-pulls.json` records the three digest pulls. Hono and Nuxt run on a disposable Docker network, and the rehearsal saves the direct Hono response to `hono.json`, Nuxt’s Hono-backed JSON response to `nuxt.json` and rendered `/palette-ssr` HTML to `nuxt-ssr.html`. It creates a stopped container from the scratch Vite image and copies `/dist/index.html` to `vite-index.html`.

## Clean up

The command removes the temporary Git checkout, build context, runtime containers and runtime network on exit. Keep the evidence directory for inspection. To remove the pulled images, use the exact digest references recorded in this run’s `docker-pulls.json` if that file exists.

```sh
if [ -f "$evidence_dir/docker-pulls.json" ]; then
  node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).map(({ image }) => image).join("\n")' \
    "$evidence_dir/docker-pulls.json" | while IFS= read -r image; do
      docker image rm -- "$image"
    done
fi
```

Remove the builder, its build cache and the registry data after the run.

```sh
docker buildx rm "$builder"
docker rm --force --volumes "$registry_name"
rm "$setup_dir/buildkitd.toml"
rmdir "$setup_dir"
```
