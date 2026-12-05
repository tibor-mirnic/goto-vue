# Rehearse a release locally

The rehearsal runs the release CLI against a disposable Git remote and a local registry. The image rehearsal exercises candidate preparation, image recovery and runtime checks. The publication rehearsals exercise Git publication, image version aliases and recovery for stable releases and hotfixes.

## Prerequisites

Use a full clone containing `a3c5a95dfc22692e04960dddf78f3c25491848b6` and its first-parent history. The rehearsal runs the release CLI from your working checkout. The fixed source supplies the three app Dockerfiles and, with the original app onboarding baseline, produces version `0.1.0` for all three apps. Use the project’s Node.js and pnpm versions. [Workspace setup](../../README.md#first-checkout)

Use a local Docker engine, Docker Buildx with a `docker-container` builder that can push by digest, `crane` v0.22.1 on `PATH`, and `curl` and `tar`. Allow network access to download public base images and the pinned package dependencies. [Crane v0.22.1 downloads](https://github.com/google/go-containerregistry/releases/tag/v0.22.1) · [Image command and runner prerequisites](pipeline-example.md)

The image rehearsal was verified on macOS arm64 with Colima, Docker CLI 29.9.2, Docker Engine 29.5.2 and Buildx 0.38.1. The host workspace used Git 2.56.0, Node.js 26.13.0 and pnpm 12.23.0.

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

Run the image rehearsal with the empty evidence directory outside the checkout. A successful run writes the verified image list as JSON to stdout.

```sh
printf 'Evidence directory %s\n' "$evidence_dir" >&2
pnpm --silent run ci-cd:release:rehearse \
  --registry "$registry" \
  --builder "$builder" \
  --evidence-dir "$evidence_dir"
```

The rehearsal prepares a candidate in a temporary checkout. The image stage archives that commit as its temporary build context, so host dependencies and generated output stay out of the build. The interruption and retry sequence reuses the candidate, registry namespace and receipt directory.

## Read the image rehearsal evidence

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

## Rehearse stable publication and recovery

Use the same registry and builder with a separate empty evidence directory.

```sh
stable_evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/goto-stable-evidence.XXXXXX")
pnpm --silent run ci-cd:release:rehearse \
  --scenario stable \
  --registry "$registry" \
  --builder "$builder" \
  --evidence-dir "$stable_evidence_dir"
```

The runner installs the frozen lockfile, builds the workspace, and starts lint and test together. The test job uses one Vitest worker within the temporary checkout to limit contention with lint. Both checks must pass before the first candidate is planned and prepared. After publication reads the advertised refs and sets its leases, a pre-push hook advances the disposable remote’s `main` with a user commit that adds a Vite asset. The stale candidate’s publication fails with empty stdout. The remote has only the user’s `main` ref and the registry has no version aliases.

The runner clones the new tip and repeats install, build, lint and test. It compares the new plan with the old plan to verify that the full unreleased range contributes and that the new Vite fix is included. The new candidate builds and verifies its own images. The two candidates have distinct commits and claim the same version tags.

For the new candidate, the push wrapper waits for the real atomic push to succeed and then returns a failure. The CLI confirms that Git already published the candidate and its annotated tags, writes the API alias and encounters an interrupted Nuxt alias write. The command exits with empty stdout. The runner advances `main` again and confirms that the older competing candidate cannot claim the winner’s tags. It reruns image verification and publication for the winning candidate using the same files and receipts. Recovery writes the missing aliases and repeats publication with no further writes.

The `old-validation/` and `fresh-validation/` directories record the tested SHAs, start and finish times, and job output. `unreleased-range.json` records both plans. Each `stable-*.tools.log` records builds, Git pushes, candidate ref updates and tag writes for its attempt. Compare the `.refs.json` files around `stable-lost-push-interrupted-alias`, `stable-fresh-resume-publish` and `stable-fresh-retry-publish` to see the branch advance and the unchanged tag object IDs. `interrupted-publication-git.json` and `interrupted-aliases.json` record the state before recovery.

`verified-publication.json` contains the exact candidate commit and its annotated tag objects read from the bare remote. The rehearsal hashes the raw registry manifests for the candidate tags, version aliases and digests, then pulls by digest and by version alias with Docker. After all checks pass, `published-release.json` and stdout contain the same completed release result.

## Rehearse hotfix publication and merge-forward

```sh
hotfix_evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/goto-hotfix-evidence.XXXXXX")
pnpm --silent run ci-cd:release:rehearse \
  --scenario hotfix \
  --registry "$registry" \
  --builder "$builder" \
  --evidence-dir "$hotfix_evidence_dir"
```

The fixture publishes the stable base `@goto/vite-app-0.1.0` and selects `refs/heads/support/field-reports` to release `0.1.1-hotfix.1` and `0.1.1-hotfix.2`. The runner captures the base tag and its object SHA in `hotfix-selection.json`. Its `activeBranches` array binds `@goto/vite-app` and target version `0.1.1` to the selected branch. For your own checkout, use the verified tag object ID from `git rev-parse 'refs/tags/@goto/vite-app-0.1.0^{tag}'` and the authorized branch mapping when writing that protected context.

Pass the context file, trusted branch ref and exact source commit to the preparation command.

```sh
pnpm --silent run ci-cd:release \
  --source-sha "$source_sha" \
  --source-ref refs/heads/support/field-reports \
  --hotfix-context "$selection_path"
```

After preparation, add the candidate SHA from the detached `HEAD` to a protected copy of the context. Pass that attempt file to both the image and publication commands. If Git publication succeeds before an alias write fails, keep the candidate checked out. Refresh the maintenance branch and tags, then rerun publication with the original source SHA, attempt context, preparation JSON, verified image JSON and receipts. [Trusted attempt and pipeline example](pipeline-example.md#explicit-hotfix-release)

```sh
git fetch --tags origin refs/heads/support/field-reports:refs/heads/support/field-reports
pnpm --silent run ci-cd:release:publish "$preparation_path" "$verified_images_path" \
  --source-sha "$source_sha" \
  --source-ref refs/heads/support/field-reports \
  --hotfix-context "$attempt_path" \
  --registry-namespace "$registry_namespace" \
  --receipt-dir "$receipt_dir"
```

`hotfix-interrupted-git.json` captures the first published Git tag while its alias is missing. `hotfix-1-retry.tools.log` records just the missing alias write. The competing branch checks use `refs/heads/alternative-repair` and record empty stdout for the selection and publication failures. `hotfix-1-publication.json` and `hotfix-2-publication.json` record the exact tag objects, annotations and Docker pulls.

To merge the fixes forward, cherry-pick the source fix commits onto `main` in order. The generated release commits with their version fields and changelogs stay in the maintenance branch history. The rehearsal cherry-picks the Vite tab title and page description fixes, verifies that `main` still declares `0.1.0`, and runs the regular stable release on `main` to calculate and publish `0.1.1`. The final tag, pulls and rendered build artifact are in `hotfix-forward-publication.json` and `hotfix-forward.index.html`. `hotfix-summary.json` records the publications and cherry-pick commits.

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

For the stable rehearsal, the exact Docker pull references are under `images[].pulls` in `verified-publication.json`.

```sh
if [ -f "$stable_evidence_dir/verified-publication.json" ]; then
  node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).images.flatMap(({ pulls }) => pulls.map(({ image }) => image)).join("\n")' \
    "$stable_evidence_dir/verified-publication.json" | while IFS= read -r image; do
      docker image rm -- "$image"
    done
fi
```

For the hotfix rehearsal, `hotfix-base-publication.json`, `hotfix-1-publication.json`, `hotfix-2-publication.json` and `hotfix-forward-publication.json` have the same `images[].pulls` format.

Remove the builder, its build cache and the registry data after the run.

```sh
docker buildx rm "$builder"
docker rm --force --volumes "$registry_name"
rm "$setup_dir/buildkitd.toml"
rmdir "$setup_dir"
```
