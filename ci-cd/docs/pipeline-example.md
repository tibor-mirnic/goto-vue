# CI/CD pipeline example

This provider-neutral YAML shows the pipeline from source validation through production promotion. The jobs share one checkout of the triggering commit and reuse the installed workspace. `capture_json` saves stdout to the named file and reads the result after the command succeeds. Keys prefixed with `planned_` describe future pipeline steps.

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

  # These two jobs run in parallel after build.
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
      - run: >-
          pnpm --silent run ci-cd:release --source-sha "$source_sha"
          --source-ref "$source_ref" --onboarding-sha "$onboarding_sha"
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
          --source-sha "$source_sha" --registry-namespace "$registry_namespace"
          --receipt-dir "$receipt_dir"
        capture_json:
          as: verified_images
          file: $release_dir/verified-images.json

      - if: verified_images.status == release
        planned_publish_git:
          atomic: true
          expected_main: candidate.sourceSha
          commit: candidate.candidateSha
          version_tags: candidate.gitTags
          image_digests: verified_images.images
          output: published_git

      - if: published_git exists
        planned_publish_image_aliases:
          images: verified_images.images
          output: published_release # published image digests after aliases succeed

  development:
    needs: [release]
    if: published_release exists
    planned_deploy:
      trigger: automatic
      images: published_release

  production:
    needs: [release, development]
    if: published_release exists
    planned_deploy:
      trigger: manual
      images: published_release
```

For a trusted release run, point local `main` at the selected commit before preparation. Pass `--onboarding-sha` while any app needs the baseline, then omit the flag. Preparation returns `no-release` when no version bumps are needed, so the run ends before registry login. [Release command flow](README.md#release-pipeline) · [Candidate prerequisites](release-candidate.md)

Save preparation stdout in a trusted runner directory outside the checkout. Pass that file and the source SHA from the triggering event to the image command in the same checkout. Provide an existing, trusted writable receipt directory outside the checkout on storage that survives retries. Keep the preparation file and candidate checkout for retries of the same candidate. The image command archives the candidate commit under the system temporary directory, which must also be outside the checkout and its Git directories. It pushes images directly to the registry.

Use Docker Buildx with a builder that supports pushes by digest, such as `docker-container`. Pass `--builder "$BUILDX_BUILDER"` when the runner selects a named builder. Put `crane` v0.22.1 on the runner’s `PATH` and configure scoped registry credentials through Docker’s configuration or credential helper for both tools. Allow a single authorized writer per candidate tag or enforce candidate tag immutability in the registry. The command saves each build digest in a receipt before writing its candidate tag. A retry accepts an existing tag only when it matches the retained receipt.

The wrapper passes the file and flags to `vpx --silent ci-cd/release.ts --images`. Progress goes to stderr. After all candidate tags resolve to the expected digests, stdout contains one JSON object with `status: release`, `sourceSha`, `candidateSha` and `images`. Each image has `packageName`, `directory`, `version`, `repository`, `candidateTag` and `digest`. Combine `repository` and `digest` as `<repository>@<digest>` for an immutable image reference. An explicit invocation with `no-release` preparation JSON returns `status: no-release` and `sourceSha` without registry access.

The planned publication job uses the internal publisher with both saved results. Keep version aliases immutable or serialize all attempts with one authorized writer per alias. Retain the saved image result with the preparation and receipts so interrupted alias publication can resume from the original digests. [Image version aliases](README.md#image-version-aliases)

## Planned hotfix job

This example reuses the full checkout, install, build, lint and test jobs above. The runner receives the hotfix selection from an authorized release request and checks it against the trusted push event. It supplies separately maintained, trusted branch bindings keyed by app and target patch. The checkout contains the selected full branch ref at the trusted event tip and the published release tags. The example selects `refs/heads/maintenance/vite-1.4`, an arbitrary branch name, for one app's published stable tag.

```yaml
# Example values supplied by the trusted runner.
trusted_hotfix_branches:
  - package_name: '@goto/vite-app'
    target_version: '1.4.3'
    branch_ref: refs/heads/maintenance/vite-1.4

trusted_hotfix_selection:
  base_tag: '@goto/vite-app-1.4.2'
  branch_ref: refs/heads/maintenance/vite-1.4
  source_sha: approved_source_sha

jobs:
  planned_hotfix:
    needs: [lint, test]
    if: >-
      trusted_hotfix_selection exists and event.kind == push
      and event.ref == trusted_hotfix_selection.branch_ref
      and event.sha == trusted_hotfix_selection.source_sha
    steps:
      - planned_prepare_hotfix:
          active_branches: trusted_hotfix_branches
          base_tag: trusted_hotfix_selection.base_tag
          branch_ref: trusted_hotfix_selection.branch_ref
          source_sha: event.sha
          output: candidate

      - if: candidate.status == release
        planned_verify_candidate_images:
          preparation: candidate
          output: verified_images

      - if: verified_images exists and verified_images.status == release
        planned_publish_git:
          atomic: true
          branch_ref: trusted_hotfix_selection.branch_ref
          expected_branch_tip: candidate.sourceSha
          commit: candidate.candidateSha
          version_tags: candidate.gitTags
          image_digests: verified_images.images
          output: published_git

      - if: published_git exists
        planned_publish_image_aliases:
          images: verified_images.images
```

The internal planner verifies the annotated base tag, the source tip and its first-parent ancestry against the checkout. It allocates the next numeric version from the verified tags on that line when the selected app has unreleased image impact. Before publishing, recheck that the selected branch owns the app and target patch. The server checks the expected branch tip and requires the tag ref to be absent before it updates both refs atomically. Confirm the Git result before adding the image alias to the verified digest.

The first hotfix in this example publishes Git tag `@goto/vite-app-1.4.3-hotfix.1` and image alias `registry.example/team/goto/vite-app:1.4.3-hotfix.1`. The next published fix uses `@goto/vite-app-1.4.3-hotfix.2` and `registry.example/team/goto/vite-app:1.4.3-hotfix.2`. Retain the saved candidate and verified image result across retries so an interrupted run can finish with the same version and digest. [Hotfix numbering and integration into main](release-planner.md#hotfix-versions)
