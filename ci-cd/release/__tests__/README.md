# Release tests

Run the commands from the repository root unless a section calls for a separate checkout. Use the project's Node.js and pnpm versions. [Workspace setup](../../../README.md#first-checkout)

## Run the focused release suite

```sh
pnpm install --frozen-lockfile
pnpm run ci-cd:release:test
```

After verifying the local Compose stack, run `pnpm exec vp run ready` to check the workspace and the focused command above for the CI/CD suite. [Local Compose verification](../../docs/local-stack.md)

## Rehearse a release locally

The rehearsal runs the release CLI against a disposable Git remote and a local registry. The smoke scenario exercises the reviewed revision’s package scripts and Dockerfiles. The image rehearsal exercises candidate preparation, image recovery and runtime checks. The publication rehearsals exercise Git publication, image version aliases and recovery for stable releases and hotfixes. The delivery rehearsal follows a completed release through development and production.

### Prerequisites

Use a full clone and the project’s Node.js and pnpm versions. The `images`, `stable`, `hotfix` and `delivery` scenarios require `a3c5a95dfc22692e04960dddf78f3c25491848b6` and its first-parent history. They run the release CLI from your working checkout against this fixed source, which supplies three app Dockerfiles and produces version `0.1.0` for each app with the original onboarding baseline. [Workspace setup](../../../README.md#first-checkout)

Use a local Docker engine, Docker Buildx with a `docker-container` builder that can push by digest, `crane` v0.22.1 on `PATH`, and `curl` and `tar`. Allow network access to download public base images and the pinned package dependencies. [Crane v0.22.1 downloads](https://github.com/google/go-containerregistry/releases/tag/v0.22.1) · [Image command and runner prerequisites](../../docs/pipeline-example.md)

The image rehearsal was verified on macOS arm64 with Colima, Docker CLI 29.9.2, Docker Engine 29.5.2 and Buildx 0.38.1. The host workspace used Git 2.56.0, Node.js 26.13.0 and pnpm 12.23.0.

### Run the rehearsal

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

### Smoke test the reviewed revision

Use the local registry and builder above with a new empty evidence directory. Run from a checkout containing the smoke runner. `--revision` defaults to `HEAD` and selects the committed code to exercise.

```sh
smoke_evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/goto-smoke-evidence.XXXXXX")
pnpm --silent run ci-cd:release:rehearse \
  --scenario smoke \
  --revision "$(git rev-parse HEAD)" \
  --registry "$registry" \
  --builder "$builder" \
  --evidence-dir "$smoke_evidence_dir"
```

The smoke runner starts a disposable checkout and a bare Git origin from the selected revision and its reachable tags, using the revision’s configured stable branch. The checkout installs its own dependencies with `pnpm install --frozen-lockfile` and runs `ci-cd:plan`, `ci-cd:release`, `ci-cd:release:images` and `ci-cd:release:publish` from its own `package.json`. If the plan omits a deployable app, the runner appends a comment to the ignore file for its configured Dockerfile. It copies the root ignore rules when creating an override. It commits the fixture change on the disposable stable branch and replans from that commit. The image stage builds every proposed app with its committed Dockerfile. The runner checks the published branch and annotated tags in the local origin and hashes each registry manifest fetched by candidate tag, version alias and digest. [Release configuration](../../docs/release-planner.md#release-configuration)

`smoke-revisions.json` records the reviewed, source and candidate commits and trees, the selected stable ref, and the paths changed in any fixture source commit. It also records the Git objects shared by the reviewed and candidate trees for the release scripts, lockfile, applicable release and Changesets configuration files, and selected Dockerfiles. `smoke-commands.json` records the checkout, arguments, starting commit and exit status of each `pnpm` command. The `.stdout` and `.stderr.log` files retain the command results. `smoke-git.json` and `smoke-registry-digests.json` retain the verification results. A successful run prints the completed release JSON. The runner removes the disposable checkout and origin on exit and leaves the evidence for inspection.

### Read the image rehearsal evidence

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

### Rehearse stable publication and recovery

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

### Rehearse hotfix publication and merge-forward

```sh
hotfix_evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/goto-hotfix-evidence.XXXXXX")
pnpm --silent run ci-cd:release:rehearse \
  --scenario hotfix \
  --registry "$registry" \
  --builder "$builder" \
  --evidence-dir "$hotfix_evidence_dir"
```

The fixture publishes the stable base `@goto/vite-app-0.1.0` and selects `refs/heads/support/field-reports` to release `0.1.1-hotfix.1` and `0.1.1-hotfix.2`. The runner captures the base tag and its object SHA in `hotfix-selection.json`. Its `activeBranches` array binds `@goto/vite-app` and target version `0.1.1` to the selected branch. For your own checkout, use the verified tag object ID from `git rev-parse 'refs/tags/@goto/vite-app-0.1.0^{tag}'` and the authorized branch mapping when writing that protected context.

The rehearsal changes the separate current ownership file after preparing the first attempt. `hotfix-reassigned-publish` records the rejected fresh publication before ownership returns to the selected branch.

Pass the context file, trusted branch ref and exact source commit to the preparation command.

```sh
pnpm --silent run ci-cd:release \
  --source-sha "$source_sha" \
  --source-ref refs/heads/support/field-reports \
  --hotfix-context "$selection_path"
```

After preparation, add the candidate SHA from the detached `HEAD` to a protected copy of the context. Pass that attempt file to both the image and publication commands. When a version alias write fails after Git publication succeeds, the rehearsal shows the failure after fetching only the published tag. It then refreshes the selected branch and tags together before running the saved publication again. [Trusted attempt and pipeline example](../../docs/pipeline-example.md#explicit-hotfix-release) · [Hotfix retry sequence](../../docs/README.md#resume-a-published-hotfix)

`hotfix-interrupted-git.json` captures the first published Git tag while its alias is missing. `hotfix-1-retry-checkout.json` records the original branch tip after the tag-only fetch and the refreshed tip before repair. `hotfix-1-retry.tools.log` records just the missing alias write. The competing branch checks use `refs/heads/alternative-repair` and record empty stdout for the selection and publication failures. `hotfix-1-publication.json` and `hotfix-2-publication.json` record the exact tag objects, annotations and Docker pulls.

To merge the fixes forward, cherry-pick the source fix commits onto `main` in order. The generated release commits with their version fields and changelogs stay in the maintenance branch history. The rehearsal cherry-picks the Vite tab title and page description fixes, verifies that `main` still declares `0.1.0`, and runs the regular stable release on `main` to calculate and publish `0.1.1`. The final tag, pulls and rendered build artifact are in `hotfix-forward-publication.json` and `hotfix-forward.index.html`. `hotfix-summary.json` records the publications and cherry-pick commits.

### Rehearse development delivery and production promotion

The pipeline example shows workspace checks and sequential host E2Es for the selected source SHA, and the delivery rehearsal publishes releases from the fixed fixture. [Pipeline example](../../docs/pipeline-example.md)

Use the same local registry and builder, with a new empty evidence directory outside the checkout. The Docker context also needs Compose and access to `nginx:stable-alpine` for the disposable distributions. Put Bash, `find` and `sha256sum` on `PATH` for the Vite manifest. The runner provisions a separate Compose project and static origin for each target. It selects image digests from the saved publication and pins the Vite image platform for the manifest comparisons. [Registry and builder setup](#run-the-rehearsal)

```sh
delivery_evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/goto-delivery-evidence.XXXXXX")
pnpm --silent run ci-cd:release:rehearse \
  --scenario delivery \
  --registry "$registry" \
  --builder "$builder" \
  --evidence-dir "$delivery_evidence_dir"
```

The scenario delivers the stable release of all three apps, then promotes a Vite-only hotfix. It occupies the development Nuxt port to force a partial deployment and records the failure in `delivery-partial.json`. After freeing the port, it reruns `docker compose up -d --no-deps --force-recreate nuxt` with the same project, env file and publication, keeping the healthy Hono container. The runner simulates manual production approval locally and requires matching evidence from successful development. The Vite hotfix keeps both runtime services in place.

The hotfix first stops after copying only `index.html` to the stage. The next attempt stops after creating the temporary link to the verified stage, before renaming it into place. After each fault, the rehearsal reads back the stable origin and probes its page and asset. It then retries the same digest and platform, verifies the new origin, and repeats the delivery to check that the verified directory stays active. See `delivery-vite-retries.json` for the active directories and probe results.

To trace an app tag after the disposable Git remote is removed, find it by `tags[].gitTag` in the retained `hotfix-base-publication.json` or `hotfix-1-publication.json` and read the recorded candidate and annotation there. Match the candidate commit to `candidateSha` in `*-prepare.stdout` and the successful publication output (`hotfix-base-publish.stdout` or `hotfix-1-retry.stdout`, with `status: completed`). In that publication, select the entry with the same `gitTag` and match its `repository@digest` to the annotation's `Image:` line. [Inspect a published Git tag](../../docs/README.md#trace-a-published-release)

Follow that digest through development and production in `delivery.json` and review `delivery-commands.log` for the target commands. The runtime entries record the running image references, image IDs and palette checks for Hono and Nuxt. For Vite, compare the full staged and active origin manifests in `*-staged.txt` and `*-active.txt` for both targets. The runner matches each readback to the extracted image tree. The `development-stable/` and `development-hotfix/` directories contain the exact publication JSON and verified `vite-site.txt` used by the production gate. [Compose verification](../../docs/local-stack.md#run-published-hono-and-nuxt-images) · [Vite extraction](../../../README.md#deploy-the-vite-static-build) · [Production gate](../../docs/pipeline-example.md#development-verification-and-production-promotion)

For a target retry, reuse the same publication and Vite platform. For production, reuse the successful development evidence from that release run. Inspect the target, keep delivery that already matches, then retry the failed steps and verify every selected app. [Deployment retry rules](../../docs/pipeline-example.md#development-verification-and-production-promotion)

### Clean up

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

For the delivery rehearsal, use the exact pull references from `hotfix-base-publication.json` and `hotfix-1-publication.json` in its evidence directory. The scenario removes its target containers and networks when it exits.

Remove the builder, its build cache and the registry data after the run.

```sh
docker buildx rm "$builder"
docker rm --force --volumes "$registry_name"
rm "$setup_dir/buildkitd.toml"
rmdir "$setup_dir"
```

## Reproduce candidate preparation at the pinned revision

Run these blocks in order in the same CI shell. Start from the repository root of a full clone with the source and its tags. The setup creates a disposable remote and checkout for the historical CLI. Keep the handoff directory for evidence.

```sh
set -eu
source_ref=refs/heads/main
source_sha=b5795b687dfee06a887c3f40d5c4b5039d896659
onboarding_sha=6e29b1882db8ea40387f56526257fb165c8912d6
reproduction_dir=$(mktemp -d "${TMPDIR:-/tmp}/goto-candidate-reproduction.XXXXXX")
handoff_dir="$reproduction_dir/evidence"
mkdir "$handoff_dir"

git clone --bare --no-local . "$reproduction_dir/origin.git"
git -C "$reproduction_dir/origin.git" update-ref "$source_ref" "$source_sha"
git -C "$reproduction_dir/origin.git" symbolic-ref HEAD "$source_ref"
git clone "$reproduction_dir/origin.git" "$reproduction_dir/checkout"
cd "$reproduction_dir/checkout"
git config user.name 'Release Reproduction'
git config user.email 'reproduction@example.invalid'
git config commit.gpgSign false

pnpm install --frozen-lockfile
```

### Validate the pinned source

Use the Vite+ commands available at this revision. Save the install, build and validation logs with the evidence.

```sh
pnpm exec vp run -r build
pnpm exec vp run -r vue:typecheck

pnpm exec vp check &
lint_pid=$!
pnpm exec vp test run &
test_pid=$!
validation_status=0
wait "$lint_pid" || validation_status=1
wait "$test_pid" || validation_status=1
test "$validation_status" -eq 0
```

### Record the plan and refs

The pinned source and onboarding baseline plan version `0.1.0` for all three apps. This revision uses historical tag names such as `@goto/vite-app-v0.1.0`.

```sh
release() {
  pnpm exec vpx --silent ci-cd/release.ts --source-sha "$source_sha" \
    --onboarding-sha "$onboarding_sha" "$@"
}

release > "$handoff_dir/plan.json"
git for-each-ref --format='%(objectname) %(refname)' refs/tags > "$handoff_dir/local-tags.before"
git ls-remote --sort=refname --refs origin refs/heads/main 'refs/tags/*' > "$handoff_dir/remote-refs.before"
```

### Prepare the pinned candidate

Confirm the pinned fixture produces a release candidate before checking the handoff.

```sh
release --prepare --source-ref "$source_ref" > "$handoff_dir/candidate.json"

candidate_field() {
  node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]' \
    "$handoff_dir/candidate.json" "$1"
}

release_status=$(candidate_field status)
test "$release_status" = release
```

### Check the handoff

Pass the image build’s selected revision to `check_candidate`. It must match the returned SHA and the clean checkout at `preparationDir`. The commit’s sole parent must be the validated source. A failing check stops the build.

```sh
check_candidate() {
  expected_sha=$(candidate_field candidateSha) || return 1
  if [ "$1" != "$expected_sha" ]; then
    echo 'Image source must be the returned candidate SHA' >&2
    return 1
  fi
  preparation_dir=$(candidate_field preparationDir) || return 1
  candidate_source=$(candidate_field sourceSha) || return 1
  current_dir=$(pwd -P) || return 1
  current_head=$(git rev-parse --verify 'HEAD^{commit}') || return 1
  candidate_parents=$(git rev-list --parents -n 1 "$1") || return 1
  checkout_status=$(git status --porcelain=v1 --untracked-files=all --ignore-submodules=none) || return 1
  test "$current_dir" = "$preparation_dir" &&
    test "$candidate_source" = "$source_sha" &&
    test "$current_head" = "$1" &&
    test "$candidate_parents" = "$1 $source_sha" &&
    test -z "$checkout_status"
}

image_sha=$(candidate_field candidateSha)
check_candidate "$image_sha"
```

To inspect the committed build inputs in the disposable reproduction, list the files and modes in the repository tree at `image_sha`. Read individual blobs directly from that commit. The image stage materializes those committed inputs at the Docker context root and selects `<directory>/Dockerfile` for each returned app. [App Dockerfiles and local image builds](../../docs/local-stack.md)

```sh
git ls-tree -r "$image_sha"
git cat-file blob "$image_sha:apps/vite/package.json"
```

### Verify the candidate and refs

Use the source commit as the wrong image revision. The check must report `Image source must be the returned candidate SHA`. Repeat with the returned SHA, then compare the candidate commit, versions and refs with the saved plan and snapshots. Review the printed changelog entries against the contributing subjects in `plan.json`.

```sh
if check_candidate "$source_sha"; then
  echo 'The check accepted the wrong image source' >&2
  exit 1
fi
check_candidate "$image_sha"

node --input-type=module - "$handoff_dir/plan.json" "$handoff_dir/candidate.json" <<'NODE'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [plan, candidate] = process.argv.slice(2).map((path) => JSON.parse(readFileSync(path, 'utf8')));
const { candidateSha, sourceSha } = candidate;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
assert.equal(plan.sourceSha, sourceSha);
const commit = git('cat-file', 'commit', candidateSha);
assert.equal(commit.slice(commit.indexOf('\n\n') + 2), `${plan.releaseCommitMessage}\n`);
assert.equal(git('show', '-s', '--format=%s', candidateSha).trimEnd(), plan.releaseCommitSubject);
assert.equal(candidate.releaseCommitSubject, plan.releaseCommitSubject);
assert.equal(candidate.releaseCommitMessage, plan.releaseCommitMessage);
assert.deepEqual(candidate.gitTags, plan.gitTags);
git('diff', '--quiet', sourceSha, candidateSha, '--', 'pnpm-lock.yaml');

const expectedApps = plan.apps.filter((app) => app.proposedVersion !== null);
assert.deepEqual(
  candidate.apps.map(({ packageName, version }) => [packageName, version]),
  expectedApps.map(({ packageName, proposedVersion }) => [packageName, proposedVersion])
);
for (const { packageName, directory, version } of candidate.apps) {
  const manifest = `${directory}/package.json`;
  assert.equal(JSON.parse(git('show', `${sourceSha}:${manifest}`)).name, packageName);
  const versioned = JSON.parse(git('show', `${candidateSha}:${manifest}`));
  assert.equal(versioned.name, packageName);
  assert.equal(versioned.version, version);
  const changelog = git('show', `${candidateSha}:${directory}/CHANGELOG.md`);
  const [, releaseNotes] = changelog.split(/^## /m);
  assert.equal(releaseNotes?.split('\n')[0], version);
  console.log(`${packageName}\n## ${releaseNotes.trimEnd()}`);
}
NODE

git for-each-ref --format='%(objectname) %(refname)' refs/tags > "$handoff_dir/local-tags.after"
git ls-remote --sort=refname --refs origin refs/heads/main 'refs/tags/*' > "$handoff_dir/remote-refs.after"
cmp "$handoff_dir/local-tags.before" "$handoff_dir/local-tags.after"
cmp "$handoff_dir/remote-refs.before" "$handoff_dir/remote-refs.after"
```
