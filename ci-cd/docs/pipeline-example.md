# CI/CD pipeline example

This YAML illustrates job dependencies and runner inputs. The jobs share one checkout of the triggering commit and reuse the installed workspace.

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
    steps:
      - run: >-
          pnpm --silent run ci-cd:release --source-sha "$source_sha"
          --source-ref "$source_ref" --onboarding-sha "$onboarding_sha"
        capture_json: candidate

      - if: candidate.status == release
        planned:
          registry_login:
            host: settings.REGISTRY_HOST # registry.example.com
            username: secrets.REGISTRY_USERNAME
            token: secrets.REGISTRY_TOKEN
          env:
            REGISTRY_NAMESPACE: settings.REGISTRY_NAMESPACE # registry.example.com/team
          git_identity: release-writer
          continue: Publish the candidate release
          output: release_manifest # JSON with verified image digests

  development:
    needs: [release]
    if: release_manifest exists
    planned_deploy:
      trigger: automatic
      images: release_manifest

  production:
    needs: [release, development]
    if: release_manifest exists
    planned_deploy:
      trigger: manual
      images: release_manifest
```

For a trusted release run, point local `main` at the selected commit. Pass the onboarding SHA while any app needs the baseline, then omit the flag. The release script emits `no-release` on a successful run with no version bumps, so publication and deployment are skipped. [Release command flow](README.md#release-pipeline) · [Candidate prerequisites](release-candidate.md)

The release command prepares the local candidate. The planned continuation calls the internal image APIs to push by digest and verify each candidate tag before publishing Git refs atomically and creating version aliases. Use a compatible Buildx builder such as `docker-container` and map the optional `BUILDX_BUILDER` setting to the image API's builder option. The registry holds the images and deployment jobs share the verified digest manifest. [Vite CDN delivery](../../README.md#deploy-the-vite-static-build)

For candidate tagging, put `crane` v0.22.1 on the runner's `PATH` and configure scoped registry credentials through Docker's configuration or credential helper. Save each build receipt in an existing, trusted writable directory outside the checkout and retain that directory across retries. Allow a single authorized writer per candidate tag or enforce candidate tag immutability in the registry. The tagging API uses the retained build digest to tag content already in the registry, then resolves the tag to verify the digest. A retry accepts an existing tag only when it matches the receipt.
