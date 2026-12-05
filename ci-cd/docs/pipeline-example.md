# CI/CD pipeline example

This provider-neutral YAML shows the job dependencies and the release commands from `package.json`. Jobs share one checkout of the selected source, along with its installed dependencies and build outputs. The runner's `capture_json` saves stdout to the named file only after the command succeeds, then exposes the parsed result. Deployment and promotion are planned.

```yaml
checkout:
  sha: event.sha
  history: full-with-tags

jobs:
  install:
    run: pnpm install --frozen-lockfile

  build:
    needs: [install]
    run: pnpm run ci-cd:build

  # These jobs run in parallel using the same build outputs.
  lint:
    needs: [build]
    run: pnpm run ci-cd:lint

  test:
    needs: [build]
    run: pnpm run ci-cd:test

  release:
    needs: [lint, test]
    if: event.kind == push and event.ref == refs/heads/main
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

  development:
    needs: [release]
    if: published_release exists and published_release.status == completed
    planned_deploy:
      trigger: automatic
      images: published_release.images
      image_reference: repository@digest

  production:
    needs: [release, development]
    if: published_release exists and published_release.status == completed
    planned_deploy:
      trigger: manual
      images: published_release.images
      image_reference: repository@digest
```

Point local `main` at the selected commit before preparation. Pass `--onboarding-sha` while an app needs the baseline. A push to `main` provides the trusted ref and SHA. A pull request targeting `main` is ineligible. Preparation returns `no-release` when no version bumps are needed, ending the run before registry login. [Candidate prerequisites](release-candidate.md)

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
      and event.ref != refs/heads/main
      and event.ref == trusted_hotfix_selection.branch_ref
      and event.sha == trusted_hotfix_selection.source_sha
    env:
      source_sha: event.sha
      source_ref: event.ref
      hotfix_context: runner.HOTFIX_CONTEXT_FILE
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
        run: >-
          pnpm --silent run ci-cd:release:publish "$release_dir/preparation.json"
          "$release_dir/verified-images.json"
          --source-sha "$source_sha" --source-ref "$source_ref"
          --hotfix-context "$release_dir/hotfix-attempt.json"
          --registry-namespace "$registry_namespace" --receipt-dir "$receipt_dir"
        capture_json:
          as: published_release
          file: $release_dir/published-release.json
```

The hotfix attempt file combines the original protected context with the candidate SHA read directly from detached `HEAD` immediately after successful preparation. The runner writes and protects this file before handing off preparation and image JSON to later steps. Retain the attempt file with the original trusted source and branch across retries. Restrict writes to the trusted runner and keep all these files outside the checkout. The image and publication commands reconstruct the expected hotfix record from those inputs and Git, then compare it to the supplied handoffs. For an explicit no-release handoff, pass the original context without a candidate SHA. [Hotfix numbering and integration into main](release-planner.md#hotfix-versions)

## Runner setup and retries

Keep the release state and an existing, writable receipt directory outside the checkout on storage that survives retries. The image command archives the candidate commit under the system temporary directory, which must be outside the checkout and its Git directories. It pushes images directly to the registry.

Use Docker Buildx with a builder that supports pushes by digest, such as `docker-container`. Pass `--builder "$BUILDX_BUILDER"` to the image command when the runner selects a named builder. Put `crane` v0.22.1 on `PATH` and configure scoped registry credentials through Docker's configuration or credential helper. Enforce immutability or serialize attempts through one authorized writer per candidate tag and version alias. For Git, configure a single push destination for `origin` and credentials authorized to publish the selected branch and planned tags. The Git server must support atomic pushes. [Git publication](README.md#git-publication) · [Image version aliases](README.md#image-version-aliases)

Successful release commands write one JSON object to stdout and send progress to stderr. A failure exits nonzero with empty stdout. The image result has `status: release`, `sourceSha`, `candidateSha` and ordered `images`. The publication result has `status: completed` after Git and every alias are verified. Each image includes its `repository` and `digest`, and publication adds its exact `gitTag` and `versionAlias`. Use `<repository>@<digest>` for deployment. Hotfix results carry the verified `hotfix` record. Explicit no-release image and publication calls return `status: no-release` and the selected source without Git remote or registry access.

After an image failure, rerun image verification with the same checkout, preparation JSON, registry namespace and receipts. A retry uses the retained build digest to verify an existing candidate tag and resumes incomplete work. After a publication failure, rerun `ci-cd:release:publish` with the same saved preparation and image results, checkout, source, registry namespace and receipts. For a hotfix, also reuse the selected branch and the protected attempt context. The publication retry recognizes confirmed Git publication, including when the branch has advanced, and completes any missing image aliases from the original digests. [Failure and retry behavior](README.md#failure-and-retry-behavior)
