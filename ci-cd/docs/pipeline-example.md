# CI/CD pipeline example

This provider-neutral YAML shows the job dependencies and the release commands from `package.json`. Dependent jobs reuse the selected source, installed dependencies and build outputs at the same workspace path, preserving pnpm links. The runner's `capture_json` saves stdout to the named file only after the command succeeds, then exposes the parsed result. The deployment steps use the [promotion rules below](#development-verification-and-production-promotion).

```yaml
checkout:
  sha: event.sha
  history: full-with-tags

jobs:
  install:
    run: pnpm install --frozen-lockfile

  build:
    needs: [install]
    env: { ENABLE_MOCK_API: 'true' }
    run: pnpm run ci-cd:build

  # These jobs run in parallel using the same build outputs.
  lint:
    needs: [build]
    run: pnpm run ci-cd:lint

  test:
    needs: [build]
    env: { E2E_USE_PREBUILT: '1' }
    steps:
      - run: pnpm run ci-cd:test --maxWorkers=1
      - run: pnpm --filter @goto/nuxt-e2e exec playwright install chromium --only-shell
      - run: pnpm run vite:e2e
      - run: pnpm run nuxt:e2e

  release:
    needs: [lint, test]
    if: event.kind == push and event.ref == settings.STABLE_REF
    env:
      source_sha: event.sha
      source_ref: event.ref
      onboarding_sha: settings.ONBOARDING_SHA
      release_dir: runner.RELEASE_STATE_DIR
      receipt_dir: runner.RELEASE_RECEIPT_DIR
      registry_namespace: settings.REGISTRY_NAMESPACE # registry.example.com/team
    steps:
      - run: |
          set -- --source-sha "$source_sha" --source-ref "$source_ref"
          if [ -n "${onboarding_sha:-}" ]; then
            set -- "$@" --onboarding-sha "$onboarding_sha"
          fi
          pnpm --silent run ci-cd:release "$@"
        capture_json:
          as: candidate
          file: $release_dir/preparation.json

      - if: candidate.status == release
        registry_login:
          host: settings.REGISTRY_HOST # registry.example.com
          username: secrets.REGISTRY_USERNAME
          token: secrets.REGISTRY_TOKEN

      - if: candidate.status == release
        run: >-
          pnpm --silent run ci-cd:release:images "$release_dir/preparation.json"
          --source-sha "$source_sha" --source-ref "$source_ref"
          --registry-namespace "$registry_namespace" --receipt-dir "$receipt_dir"
        capture_json:
          as: verified_images
          file: $release_dir/verified-images.json

      - if: verified_images exists and verified_images.status == release
        run: >-
          pnpm --silent run ci-cd:release:publish "$release_dir/preparation.json"
          "$release_dir/verified-images.json"
          --source-sha "$source_sha" --source-ref "$source_ref"
          --registry-namespace "$registry_namespace" --receipt-dir "$receipt_dir"
        capture_json:
          as: published_release
          file: $release_dir/published-release.json

      - if: published_release exists and published_release.status == completed
        save_on_success: published-release

  # Select release or hotfix_release from this run as publication_job.
  development:
    needs: [publication_job]
    if: publication_job.artifacts.published-release exists
    deploy:
      trigger: automatic
      input: published-release
      environment_lock: development
      steps: [select-development-apps, deliver-and-verify]
      save_on_whole_release_success: verified-development

  production:
    needs: [publication_job, development]
    if: development.artifacts.verified-development exists
    deploy:
      trigger: manual-for-release-run
      environment_lock: production
      inputs: [published-release, verified-development]
      steps: [verify-development-evidence, deliver-and-verify]
```

The host suites run sequentially against the shared build outputs with the mock flag enabled at build and startup. [Host E2E commands](../../README.md#host-end-to-end-tests)

Set `STABLE_REF` in protected pipeline settings to the full authorized branch ref, typically `refs/heads/main`. The CLI resolves the expected stable ref from the selected commit’s Changesets `baseBranch`, which defaults to `main`. When moving stable releases to another branch, update the committed `baseBranch`, the protected runner setting and the Git host’s branch rules together. The authorized push event supplies the source ref and SHA. Point the local authorized branch at that SHA before preparation. A pull request targeting the stable branch is ineligible.

Pass `--onboarding-sha` while an app needs the baseline. Preparation returns `no-release` when no version bumps are needed, ending the run before registry login. [Candidate prerequisites](release-candidate.md)

## Explicit hotfix release

Reuse the checkout, install, build, lint and test jobs. The following release job selects an arbitrary maintenance branch for one app's published stable tag. The runner gets the source and full branch ref from an authorized release request. It admits the job only when the trusted push event matches both. The checkout includes that local branch ref at the selected source and the published release tags.

Supply `hotfix_context` from protected runner state outside the checkout. Its `baseTag` comes from the authorized request. At selection time, resolve the object ID of that published annotated tag from a trusted snapshot with `git rev-parse --verify "refs/tags/$base_tag^{tag}"` and pin it as `baseTagSha`. The runner supplies `activeBranches` from independent policy, with one owner per app and target patch. An example context for preparation follows.

```json
{
  "baseTag": "@goto/vite-app-1.4.2",
  "baseTagSha": "2f73c1ab8e29405d6a7c8bfd351de0149a06e24b",
  "activeBranches": [
    {
      "packageName": "@goto/vite-app",
      "targetVersion": "1.4.3",
      "branchRef": "refs/heads/maintenance/vite-1.4"
    }
  ]
}
```

```yaml
jobs:
  hotfix_release:
    needs: [lint, test]
    if: >-
      trusted_hotfix_selection exists and event.kind == push
      and event.ref starts_with refs/heads/
      and event.ref != settings.STABLE_REF
      and event.ref == trusted_hotfix_selection.branch_ref
      and event.sha == trusted_hotfix_selection.source_sha
    env:
      source_sha: event.sha
      source_ref: event.ref
      hotfix_context: runner.HOTFIX_CONTEXT_FILE
      hotfix_owners: runner.HOTFIX_OWNERS_FILE
      release_dir: runner.RELEASE_STATE_DIR
      receipt_dir: runner.RELEASE_RECEIPT_DIR
      registry_namespace: settings.REGISTRY_NAMESPACE # registry.example.com/team
    steps:
      - run: >-
          pnpm --silent run ci-cd:release --source-sha "$source_sha"
          --source-ref "$source_ref" --hotfix-context "$hotfix_context"
        capture_json:
          as: candidate
          file: $release_dir/preparation.json

      - if: candidate.status == release
        run: |
          set -eu
          candidate_sha=$(git rev-parse --verify 'HEAD^{commit}')
          node --input-type=module -e '
            import { readFileSync } from "node:fs";
            const [contextFile, candidateSha] = process.argv.slice(1);
            const context = JSON.parse(readFileSync(contextFile, "utf8"));
            process.stdout.write(JSON.stringify({ ...context, candidateSha }) + "\n");
          ' "$hotfix_context" "$candidate_sha"
        capture_json:
          as: hotfix_attempt
          file: $release_dir/hotfix-attempt.json

      - if: candidate.status == release
        registry_login:
          host: settings.REGISTRY_HOST # registry.example.com
          username: secrets.REGISTRY_USERNAME
          token: secrets.REGISTRY_TOKEN

      - if: hotfix_attempt exists
        run: >-
          pnpm --silent run ci-cd:release:images "$release_dir/preparation.json"
          --source-sha "$source_sha" --source-ref "$source_ref"
          --hotfix-context "$release_dir/hotfix-attempt.json"
          --registry-namespace "$registry_namespace" --receipt-dir "$receipt_dir"
        capture_json:
          as: verified_images
          file: $release_dir/verified-images.json

      - if: verified_images exists and verified_images.status == release
        lock: protected-hotfix-ownership
        run: >-
          pnpm --silent run ci-cd:release:publish "$release_dir/preparation.json"
          "$release_dir/verified-images.json"
          --source-sha "$source_sha" --source-ref "$source_ref"
          --hotfix-context "$release_dir/hotfix-attempt.json"
          --hotfix-owners "$hotfix_owners"
          --registry-namespace "$registry_namespace" --receipt-dir "$receipt_dir"
        capture_json:
          as: published_release
          file: $release_dir/published-release.json

      - if: published_release exists and published_release.status == completed
        save_on_success: published-release
```

The hotfix attempt file combines the original protected context with the candidate SHA read directly from detached `HEAD` immediately after successful preparation. The runner writes and protects this file before handing off preparation and image JSON to later steps. Retain the attempt file with the original trusted source and branch across retries. Restrict writes to the trusted runner and keep all these files outside the checkout. The image and publication commands reconstruct the expected hotfix record from those inputs and Git, then compare it to the supplied handoffs. For an explicit no-release handoff, pass the original context without a candidate SHA. [Hotfix numbering and integration](release-planner.md#hotfix-versions)

Supply `--hotfix-owners` from the runner's current protected maintenance-line policy as a JSON object containing `activeBranches` in the same format as the selection context. Read or export that policy under the same lock used for ownership changes. Hold the lock through the publication command so ownership cannot change between its check and the atomic push. The command reads the current file after image alias preflight, immediately before a fresh hotfix push. Exactly one entry for the selected app and target patch must name the selected branch. Missing, invalid, ambiguous or reassigned ownership stops a fresh push.

Once the publisher verifies that the same candidate and version tag were already published on the selected branch, the saved attempt authorizes repair of that attempt's exact image aliases. This recovery and explicit no-release publication do not read the current ownership file.

## Development verification and production promotion

For a completed publication from `release` or `hotfix_release`, the runner uploads `published-release.json` in the immutable, protected `published-release` artifact. Pin `VITE_PLATFORM` with that artifact when Vite is released. Each target validates the saved JSON with `readPublishedRelease` and uses its released apps and `repository@digest` references. A no-release result skips deployment. An invalid publication or an app without a target mapping stops the job. Serialize deployment attempts per environment through delivery and verification. [Published release reader](../deploy/publishedRelease.ts)

In `select-development-apps`, hold the development environment lock through selection, target delivery, verification and success evidence creation. Use protected runner storage outside the checkout that survives retries. Keep the highest selected version, candidate SHA and digest by app package name. Compare the versions from the verified publication numerically by major, minor and patch. At the same target version compare hotfix counters numerically, with the final stable release above every hotfix for that version. For example, `2.1.0` can advance to `2.1.1-hotfix.2`, then to `2.1.1-hotfix.10`, then to `2.1.1`. Once selected, `2.2.0` supersedes those maintenance releases. [Disposable runner selection](../release/__tests__/rehearsal/development.ts)

An incoming app below its recorded version is superseded. An equal version is eligible when its candidate SHA and digest match. A conflicting equal version fails the attempt before any target writes. Atomically record all newer selections before the first target write. Retain that state after interruption and retry pending work with the same publication. Report outcomes per app. A fully superseded run makes zero target writes, and a partially superseded run delivers only its eligible apps. Resume a busy attempt after the environment lock becomes available. Intentional rollback requires an explicit selection outside automatic scheduling. [Disposable target rehearsal](../release/__tests__/rehearsal/delivery.ts)

Use the runner's managed environment lock for shared targets. The local rehearsal uses a lock directory inside its disposable fixture. If the process is killed, confirm the previous runner has exited and can make no more target writes before removing the orphaned `lock` directory. Keep `selection.json` in place for any retry against the same target.

Initialize empty selection state only for a new, empty target. For a populated target, initialize or restore the state under the environment lock from verified prior selections, including pending work. Stop automatic delivery if those selections cannot be recovered.

In `deliver-and-verify`, use the same delivery steps on both targets. For the selected Hono and Nuxt services, use `docker compose up -d --no-deps` with the target's own project and env file. Clear inherited `API_IMAGE`, `NUXT_IMAGE` and `NUXT_PORT` before invoking Compose so it reads the target env file. Update only the selected image references and verify the running reference, image ID and HTTP responses. For Vite, use `crane export` with the saved digest and platform, stage the extracted tree, then compare its full file manifest to a readback from the staged origin before activating it. Verify the active origin and distribution routes after the switch. [Compose commands and checks](local-stack.md#run-published-hono-and-nuxt-images) · [Vite extraction and routes](../../README.md#deploy-the-vite-static-build)

Generate the same Vite manifest for the extracted files and each origin readback. Use Bash and `sha256sum`. Set `site` to the local extraction and `manifest` to an absolute path outside it.

```bash
set -euo pipefail
vite_manifest() (
  cd "$1"
  test -z "$(find . ! -type d ! -type f -print)"
  printf '%s\n' "$VITE_PLATFORM"
  find . -type f -exec sha256sum -- {} + | LC_ALL=C sort
)
test -f "$site/index.html"
vite_manifest "$site" > "$manifest"
```

For a filesystem origin, the following example uses an existing absolute `origin` directory and the `candidate_sha` from the saved publication. The origin serves through the `vite` symlink. Run these steps under the environment lock with Linux `mv -T` support. Keep the temporary link beside the active link so that the final rename switches the origin atomically.

```bash
candidate="$origin/$candidate_sha"
active=$(readlink -f "$origin/vite" || true)
reuse=false
case "$active" in
  "$candidate"|"$candidate".*)
    vite_manifest "$origin/vite" > "${manifest}.active"
    if cmp -s "$manifest" "${manifest}.active"; then
      reuse=true
    fi
    ;;
esac
if [ "$reuse" = false ]; then
  stage=$(mktemp -d "$candidate.XXXXXX")
  cp -R "$site/." "$stage/"
  vite_manifest "$stage" > "${manifest}.staged"
  cmp "$manifest" "${manifest}.staged"
  chmod -R a+rX "$stage"
  rm -f "$origin/next"
  ln -s "$stage" "$origin/next"
  mv -Tf "$origin/next" "$origin/vite"
fi
vite_manifest "$origin/vite" > "${manifest}.active"
cmp "$manifest" "${manifest}.active"
```

A failed copy leaves an inactive directory. A failure after `ln` leaves an inactive link. Retry with the same saved digest and platform. A retry that still needs activation creates another fresh stage and clears the old temporary link just before making the new one. After verification, remove abandoned staging directories under the environment lock once no active or retained release refers to them. For a managed static origin, use its staged release and atomic activation operations with the same readback checks.

Save `verified-development` only after every app in the publication was eligible and passed its development checks in that attempt. Include an exact copy of `published-release.json` and, when Vite was released, the verified active origin manifest as `vite-site.txt`. Keep the artifact immutable and tied to the successful development job of that release run. A superseded, interrupted or failed attempt leaves no new eligible evidence. Existing whole-release evidence remains eligible for an explicit production promotion after development advances.

Production requires manual approval for a specific release run and its successful development artifact. Fetch the two artifacts by their immutable IDs from that run and require the development job's success before using the files. From the workspace root, set `publication` to the saved JSON and `verified_dev` to the downloaded development artifact directory. Run this gate in `verify-development-evidence` before obtaining production target credentials or writing to the target.

```bash
set -euo pipefail
cmp "$publication" "$verified_dev/published-release.json"
VITE_IMAGE=$(node --input-type=module -e '
  import { readPublishedRelease } from "./ci-cd/deploy/publishedRelease.ts";
  const release = readPublishedRelease(process.argv[1]);
  if (release.status !== "completed") throw new Error("Expected a completed release.");
  const vite = release.images.find(({ directory }) => directory === "apps/vite");
  process.stdout.write(vite?.imageReference ?? "");
' "$publication")
if [ -n "$VITE_IMAGE" ]; then
  test -s "$verified_dev/vite-site.txt"
else
  test ! -e "$verified_dev/vite-site.txt"
fi
```

For Vite, also extract the saved digest and generate its manifest locally before production target writes. Match it against development, then require the same match for the staged and active production origin readbacks.

```bash
cmp "$verified_dev/vite-site.txt" "$manifest"
```

For a deployment retry, select the same saved artifacts and platform. Inspect each selected service's running image and HTTP response or the active Vite origin and routes. Keep delivery that already matches and retry the failed work. Recheck every selected app before reporting success. Retry and promotion begin with the saved publication and use only deployment steps.

## Runner setup and retries

Keep the release state and an existing, writable receipt directory outside the checkout on storage that survives retries. The image command archives the candidate commit under the system temporary directory, which must be outside the checkout and its Git directories. It pushes images directly to the registry.

Use Docker Buildx with a builder that supports pushes by digest, such as `docker-container`. Pass `--builder "$BUILDX_BUILDER"` to the image command when the runner selects a named builder. Put `crane` v0.22.1 on `PATH` and configure scoped registry credentials through Docker's configuration or credential helper. Enforce immutability or serialize attempts through one authorized writer per candidate tag and version alias. [Image version aliases](README.md#image-version-aliases)

Configure a single push destination for `origin` and credentials authorized to publish the selected branch and planned tags. Before enabling publication, qualify atomic push on the intended Git host with its release protection rules and identity. [Git host qualification](git-host-qualification.md) · [Git publication](README.md#git-publication)

Set `REGISTRY_NAMESPACE` to the registry host followed by a lowercase repository prefix, such as `registry.example.com/team/staging`. A single-label registry host requires an explicit port, as in `registry:5000/team`. The spelling `localhost` also works without a port. Use brackets around IPv6 addresses, as in `[::1]:5000/team`.

The source commit defines deployable apps, Dockerfiles, repository suffixes, Git metadata identity and image impact inputs. Keep the triggering ref and SHA, registry namespace and credentials, receipts and hotfix inputs in runner-controlled settings or storage. [Release configuration](release-planner.md#release-configuration)

Successful release commands write one JSON object to stdout and send progress to stderr. A failure exits nonzero with empty stdout. The image result has `status: release`, `sourceSha`, `candidateSha` and ordered `images`. The publication result has `status: completed` after Git and every alias are verified. Each image includes its `repository` and `digest`, and publication adds its exact `gitTag` and `versionAlias`. Use `<repository>@<digest>` for deployment. Hotfix results carry the verified `hotfix` record. Explicit no-release image and publication calls return `status: no-release` and the selected source without Git remote or registry access.

An image with a repository suffix different from the package-derived default includes `repositoryPath` in both results. The completed publication also records `registryNamespace` when it contains such an image, and records `stableRef` when the source config selects a branch other than `refs/heads/main`. Retain the publication JSON as written for deployment and promotion.

After an image failure, rerun image verification with the same checkout, preparation JSON, registry namespace and receipts. A retry uses the retained build digest to verify an existing candidate tag and resumes incomplete work. After a publication failure, rerun `ci-cd:release:publish` with the same saved preparation and image results, checkout, source, registry namespace and receipts. For a hotfix, also reuse the selected branch and the protected attempt context. When the retry may still need to push, take the ownership lock and supply the current ownership file. The publication retry recognizes confirmed Git publication, including when the branch has advanced, and completes any missing image aliases from the original digests. [Failure and retry behavior](README.md#failure-and-retry-behavior)
