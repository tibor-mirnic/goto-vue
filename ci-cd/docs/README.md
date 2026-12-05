# App release process

Follow a provider-neutral example from checkout through image verification and planned production promotion, including runner inputs and registry authentication. [CI/CD pipeline example](pipeline-example.md)

The read-only planner previews which of `@goto/api`, `@goto/nuxt-app` and `@goto/vite-app` need a version bump and produces a JSON plan. [Run the release planner](release-planner.md)

The hotfix versioning rules cover the patch target, sequence, Git tags and image version aliases for the planned workflow. [Hotfix versions](release-planner.md#hotfix-versions)

Prepare a versioned local commit after validation and verify the exact SHA for the image build. [Prepare and verify a release candidate](release-candidate.md)

Exercise the candidate handoff, registry retries and digest-based delivery with a disposable local registry. [Run the release rehearsal](release-rehearsal.md)

Build the app images and verify Vite static delivery, Hono and Nuxt SSR together on your machine. [Run the local Compose stack](local-stack.md)

## Release pipeline

The release CLI prepares a local candidate and uses the saved preparation JSON to build and verify its images in the registry. Git publication, image version aliases and deployment are planned.

For `@goto/vite-app` at version `1.2.3`, the planner returns `@goto/vite-app-1.2.3` as the Git tag name and writes `@goto/vite-app:v1.2.3` in the release commit body. With `registry.example/team` as the registry namespace, the image command stages `registry.example/team/goto/vite-app:candidate-<sha>`, where `<sha>` is the full candidate commit SHA. The planned version alias is `registry.example/team/goto/vite-app:1.2.3` and will point to the same verified digest.

```mermaid
flowchart TD
    Command{"Which release command?"}
    Command -->|ci-cd:plan| Preview["Calculate a read-only release plan"]
    Preview --> PlanJSON["Write plan JSON"]
    Command -->|ci-cd:release| Plan["Calculate the plan for the validated main revision"]
    Plan --> Apps{"Any app needs a release?"}
    Apps -->|No| Done["Write no-release JSON and finish"]
    Apps -->|Yes| Candidate["Apply versions and changelogs and commit locally"]
    Candidate --> Handoff["Save preparation JSON"]
    Command -->|ci-cd:release:images| Images["Read the saved preparation JSON"]
    Handoff --> Images
    Images -->|no release| Done
    Images -->|release| Verify["Push candidate images by digest and verify candidate tags"]
    Verify --> Digests["Write verified image digests"]
```

Install workspace dependencies and tools once for the selected `main` source SHA. Build the workspace and run Vue type checks, then run lint and test in parallel using those build outputs. Release preparation starts in the same checkout after both checks pass. [Source validation and preparation commands](release-candidate.md)

| Step                            | What it produces                                                                                                                                                                                                                                                                                                                               |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install                         | The installed workspace and pinned tools for the source SHA, available to downstream jobs.                                                                                                                                                                                                                                                     |
| Build                           | Workspace build outputs, including package exports, and Vue type check results for the source SHA.                                                                                                                                                                                                                                             |
| Lint                            | Workspace formatting, lint and type check results for the same SHA.                                                                                                                                                                                                                                                                            |
| Test                            | Test results for the same SHA.                                                                                                                                                                                                                                                                                                                 |
| Plan                            | A read-only JSON plan with app versions, contributing commits, the release commit subject and full message, and ordered Git tags. A `no-release` result completes the run before candidate creation.                                                                                                                                           |
| Prepare the candidate           | Generate the planned Changesets input, verify the effective release list with `changeset status` and run `changeset version` in the existing release checkout. Verify the planned versions, app changelogs and unchanged lockfile. Commit with the exact release message. The candidate SHA identifies the input to every release image build. |
| Build, push and verify images   | One image per affected app, built from the exact candidate. Push by digest, save the build receipt, attach a tag tied to the candidate SHA and verify the registry digest. The command returns the complete verified image list after every app succeeds.                                                                                      |
| Publish Git refs (planned)      | A fast-forward of `main` from the expected source SHA and one annotated version tag per released app. Use the tag names from the plan. Each tag points to the same release commit and records its app’s image repository and verified digest. Publish `main` and all tags in one atomic Git push on a supporting server.                       |
| Publish image aliases (planned) | Immutable per-app version aliases pointing to the verified digests. This registry step follows Git publication.                                                                                                                                                                                                                                |
| Deploy to development (planned) | An automatic deployment of the published image references by digest after release completes.                                                                                                                                                                                                                                                   |
| Promote to production (planned) | A manual promotion of the same published digests.                                                                                                                                                                                                                                                                                              |

In the planned deployments, the API and Nuxt run their images. The Vite image packages the static build from `apps/vite/dist/`. Both environments extract the Vite files from the same verified image digest for CDN delivery. The CDN serves client routes such as `/palette` and sends same-origin API requests to Hono. [Vite deployment and routing](../../README.md#deploy-the-vite-static-build)

## Failure and retry behavior

- **Install, build, lint, test, planning or candidate preparation returns an error.** Stop before building release images. A Changesets result that differs from the plan stops candidate preparation.
- **An image build, push or digest check fails.** Retry the image command using the same checkout, preparation JSON, source SHA, registry namespace and receipt directory. The command uses retained receipts to verify existing tags and resume incomplete work. A missing receipt for an existing tag or a conflicting digest blocks verification.

The planned publication and deployment stages have their own retry conditions.

- **`main` advances before publication.** Install and build for the new tip, then run lint and test in parallel. Prepare its candidate only after both checks pass. Replan the full still-unreleased range.
- **A publication response is interrupted or ambiguous.** Inspect the actual Git refs and registry digests. Resume matching work and report conflicts. If Git publication succeeded and an alias is missing, add the alias from its verified digest.
- **A deployment fails.** Retry with the same published version and digest. Production still requires manual promotion.
