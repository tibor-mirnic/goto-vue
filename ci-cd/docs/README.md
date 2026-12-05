# App release process

Follow a provider-neutral example from checkout through publication and planned production promotion, including runner inputs and registry authentication. [CI/CD pipeline example](pipeline-example.md)

The read-only planner previews which of `@goto/api`, `@goto/nuxt-app` and `@goto/vite-app` need a version bump and produces a JSON plan. [Run the release planner](release-planner.md)

Configure app discovery, Dockerfiles, image repositories, Git identity and additional image inputs in `ci-cd/release.yaml`. [Release configuration reference](release-config.md)

The hotfix versioning rules cover the patch target, sequence, Git tags and image version aliases. [Hotfix versions](release-planner.md#hotfix-versions)

Prepare a versioned local commit after validation and verify the exact SHA for the image build. [Prepare and verify a release candidate](release-candidate.md)

Build the app images and verify Vite static delivery, Hono and Nuxt SSR together on your machine. [Run the local Compose stack](local-stack.md)

## Release pipeline

The release CLI prepares a local candidate and uses the saved preparation JSON to build and verify its images in the registry. Run `ci-cd:release:publish` with the two saved JSON results to publish the Git refs and image version aliases. The command returns one `completed` JSON result with the source, candidate and ordered images, including each app's Git tag, version alias and digest. [Publication command and trusted inputs](pipeline-example.md)

For `@goto/vite-app` at version `1.2.3`, the planner returns `@goto/vite-app-1.2.3` as the Git tag name and writes `@goto/vite-app:v1.2.3` in the release commit body. With `registry.example/team` as the registry namespace, the image command stages `registry.example/team/goto/vite-app:candidate-<sha>`, where `<sha>` is the full candidate commit SHA. The publisher adds `registry.example/team/goto/vite-app:1.2.3` at the same verified digest.

```mermaid
flowchart TD
    Command{"Which release command?"}
    Command -->|ci-cd:plan| Preview["Calculate a read-only release plan"]
    Preview --> PlanJSON["Write plan JSON"]
    Command -->|ci-cd:release| Plan["Calculate the plan for the selected stable or hotfix source"]
    Plan --> Apps{"Any app needs a release?"}
    Apps -->|No| Done["Write no-release JSON and finish"]
    Apps -->|Yes| Candidate["Apply versions and changelogs and commit locally"]
    Candidate --> Handoff["Save preparation JSON"]
    Command -->|ci-cd:release:images| Images["Read the saved preparation JSON"]
    Handoff --> Images
    Images -->|no release| Done
    Images -->|release| Verify["Push candidate images by digest and verify candidate tags"]
    Verify --> Digests["Save verified image digests"]
    Command -->|ci-cd:release:publish| Publish["Read the saved preparation and verified image JSON"]
    Handoff --> Publish
    Digests --> Publish
    Publish -->|no release| Done
    Publish -->|release| Complete["Confirm Git refs and image aliases and write publication JSON"]
```

Install workspace dependencies and tools once for the selected source SHA. Build the workspace and run Vue type checks, then run lint and test in parallel using those build outputs. Release preparation starts in the same checkout after both checks pass. [Source validation and preparation commands](release-candidate.md)

| Step                            | What it produces                                                                                                                                                                                                                                                                                                                               |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install                         | The installed workspace and pinned tools for the source SHA, available to downstream jobs.                                                                                                                                                                                                                                                     |
| Build                           | Workspace build outputs, including package exports, and Vue type check results for the source SHA.                                                                                                                                                                                                                                             |
| Lint                            | Workspace formatting, lint and type check results for the same SHA.                                                                                                                                                                                                                                                                            |
| Test                            | Test results for the same SHA.                                                                                                                                                                                                                                                                                                                 |
| Plan                            | A read-only JSON plan with app versions, contributing commits, the release commit subject and full message, and ordered Git tags. A `no-release` result completes the run before candidate creation.                                                                                                                                           |
| Prepare the candidate           | Use Changesets to assemble the releases in memory and verify each planned bump before applying it in the checkout. Verify app manifests and changelogs, the unchanged lockfile and the candidate’s modified paths. Commit with the exact release message and the source as its sole parent. Every release image builds from the candidate SHA. |
| Build, push and verify images   | One image per affected app, built from the exact candidate. Push by digest, save the build receipt, attach a tag tied to the candidate SHA and verify the registry digest. The command returns the complete verified image list after every app succeeds.                                                                                      |
| Publish Git refs                | One atomic push advances the configured stable branch or the selected hotfix branch from the verified source SHA and creates the planned annotated version tags. Each tag points directly to the candidate and records its app’s image repository and verified digest.                                                                         |
| Publish image aliases           | Per-app version aliases pointing to the verified digests. This registry step follows Git publication.                                                                                                                                                                                                                                          |
| Deploy to development (planned) | An automatic deployment of the published image references by digest after release completes.                                                                                                                                                                                                                                                   |
| Promote to production (planned) | A manual promotion of the same published digests.                                                                                                                                                                                                                                                                                              |

In the planned deployments, the API and Nuxt run their images. The Vite image packages the static build from `apps/vite/dist/`. Both environments extract the Vite files from the same verified image digest for CDN delivery. The CDN serves client routes such as `/palette` and sends same-origin API requests to Hono. [Vite deployment and routing](../../README.md#deploy-the-vite-static-build)

## Git publication

The publication command uses the single configured push destination for `origin` for inspection and publication. Git applies the named remote’s transport settings, such as HTTP proxy and authentication method or custom upload-pack and receive-pack services. The atomic push uses only explicit leased updates for the selected branch and planned tags. The Git server must support atomic push and provide direct branch and tag refs. The update requires the branch to point to the original source and all planned version tag refs to be absent. The verified candidate has that source as its sole parent.

Hotfix publication requires the runner’s protected attempt context, with the pinned base tag object, expected candidate SHA and independent branch binding for the app and patch version. The publisher checks the selected branch, first-parent lineage and base tag against the verified release. Keep the published base and earlier version tags immutable on the server. The atomic push updates only the selected branch and its new version tag. [Explicit hotfix release](pipeline-example.md#explicit-hotfix-release)

For a fresh hotfix push, the runner supplies the current protected ownership file with `--hotfix-owners` and holds the lock shared with maintenance ownership changes. The publisher checks current ownership for the exact app and target patch immediately before the push. Verified prior Git publication permits repair of that attempt’s exact image aliases using its saved protected context. [Runner ownership and recovery](pipeline-example.md#explicit-hotfix-release)

After each push attempt, the publisher reads the remote refs again. It confirms publication when the candidate is on the selected branch’s first-parent history and every planned tag points directly to that candidate with its verified image digest. This check also lets a retry recognize a completed publication after later commits advance the branch.

### Trace a published release

With the app tag available locally, read its candidate commit and `Image:` annotation from the full tag ref.

```sh
tag_ref=refs/tags/@goto/vite-app-1.2.3
git rev-parse --verify "${tag_ref}^{commit}"
git cat-file tag "$tag_ref"
```

Find the protected publication with `status: completed` and a `candidateSha` matching that commit. Find the app in `images[]` by its exact `gitTag` and match its `repository@digest` to the annotation's `Image:` line. Use the saved publication to check the running image or delivered Vite files. [Development verification and production promotion](pipeline-example.md#development-verification-and-production-promotion)

## Image version aliases

Enforce immutable version tags in the registry or assign one authorized writer per alias and serialize every attempt across inspection, update and retry. Keep the saved preparation and verified image results, candidate checkout, trusted build receipts and candidate image tags available for retries.

After verifying the saved results and inspecting the Git remote, the publication command checks every planned version alias before a fresh push. Each alias must be absent or resolve to the verified digest. A conflicting digest or an inconclusive lookup stops the attempt before any Git refs or aliases are written.

After confirming Git publication, including on retries, the command reads each alias again. It uses the exact manifest version for each alias, including the hotfix suffix. An existing alias with the verified digest counts as published. When the registry confirms an alias is missing, the publisher tags the existing digest and reads the alias back, including when the write response is lost. A conflicting digest or an inconclusive lookup stops the release. Before returning success, the publisher checks that every candidate tag and version alias resolves to the digest recorded in its Git tag.

## Failure and retry behavior

- **Install, build, lint, test, planning or candidate preparation returns an error.** Stop before building release images. A Changesets result that differs from the plan stops candidate preparation.
- **An image build, push or digest check fails.** Retry the image command using the same checkout, preparation JSON, source SHA, registry namespace and receipt directory. The command uses retained receipts to verify existing tags and resume incomplete work. A missing receipt for an existing tag or a conflicting digest blocks verification.
- **The selected branch advances before publication.** When the release is absent, replan the full still-unreleased range at the new tip. Install and build for that revision, then run lint and test in parallel before preparing its candidate.
- **A Git push is rejected or its response is interrupted.** The publisher inspects the remote for the saved attempt. A retry returns the confirmed result for the matching candidate and tags. A partial or conflicting ref set stops publication.
- **Image version alias publication stops partway.** Rerun `ci-cd:release:publish` with the same saved results, candidate checkout, source SHA, registry namespace and receipts. The publisher recognizes the completed Git release even after the branch advances, skips matching aliases and creates missing ones from the original registry digests. This retry requires zero builds or blob uploads. [Hotfix retry sequence](#resume-a-published-hotfix)
- **A deployment fails.** Retry with the same published version and digest. Production still requires manual promotion.

### Resume a published hotfix

Use the retained disposable checkout at the preparation result’s `preparationDir`, with `origin` fetching from the same repository used for publication. Use the saved `candidate_sha` from the protected attempt, the original `source_sha` and full maintenance branch `source_ref` from the runner, and the original preparation, verified image manifest, protected attempt, registry namespace and receipt paths. Run the following with the runner’s Git and registry credentials.

```sh
(
  set -eu
  git switch --detach "$candidate_sha"
  git fetch --atomic --tags origin "$source_ref:$source_ref"
  pnpm --silent run ci-cd:release:publish "$preparation_path" "$verified_images_path" \
    --source-sha "$source_sha" --source-ref "$source_ref" \
    --hotfix-context "$attempt_path" \
    --registry-namespace "$registry_namespace" --receipt-dir "$receipt_dir"
)
```

The explicit refspec refreshes the local maintenance branch together with the tags. A tag-only fetch leaves that branch at the old source, so first-parent validation rejects the published tag. Preserve the saved source SHA even when the branch has advanced. If the fetch reports a ref conflict, stop and investigate the checkout and remote. The publisher verifies the selected branch, exact candidate and annotated tag on the remote before it repairs the alias from the original digest.
