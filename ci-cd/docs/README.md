# App release process

The read-only planner is available today. It previews which of `@goto/api`, `@goto/nuxt-app` and `@goto/vite-app` need a version bump and produces a JSON plan. The pipeline below describes the planned steps for building, publishing and deploying those releases. [Run the release planner](release-planner.md)

Build the app images and verify Vite static delivery, Hono and Nuxt SSR together on your machine. [Run the local Compose stack](local-stack.md)

## Planned pipeline

```mermaid
flowchart TD
    Source["Select the source commit on main"]
    Source --> Build["Build"]
    Source --> Lint["Lint"]
    Source --> Test["Test"]
    Build --> Checks{"Did all three jobs pass?"}
    Lint --> Checks
    Test --> Checks
    Checks -->|No| ValidationFailed["Stop before release"]
    Checks -->|Yes| Plan["Calculate the release plan"]
    Plan --> Apps{"Any apps to release?"}
    Apps -->|No| Done["Finish successfully"]
    Apps -->|Yes| Candidate["Prepare a local versioned candidate"]
    Candidate --> Images["Build and push candidate images"]
    Images --> Verified{"Is every planned image digest verified?"}
    Verified -->|No| ImageFailed["Stop before publishing Git refs"]
    Verified -->|Yes| Git["Publish main and annotated release tags"]
    Git --> Aliases["Publish image version aliases"]
    Aliases --> Dev["Deploy verified digests to development"]
    Dev --> Approval{"Manual production promotion?"}
    Approval -->|Yes| Prod["Deploy the same digests to production"]
```

Build, lint and test run in parallel in independent clean workspaces pinned to the same source SHA. Each job builds the workspace dependencies it needs. Release starts only after all three jobs pass for that SHA.

| Step                          | What it produces                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build                         | Build results for the source SHA using the workspace build tasks.                                                                                                                                                                                                                                                                                                                                                                           |
| Lint                          | Workspace formatting, lint and type check results for the same SHA.                                                                                                                                                                                                                                                                                                                                                                         |
| Test                          | Test results for the same SHA.                                                                                                                                                                                                                                                                                                                                                                                                              |
| Plan                          | A read-only JSON plan with app versions, contributing commits, the proposed release title and ordered Git tags. A `no-release` result completes the run before candidate creation.                                                                                                                                                                                                                                                          |
| Prepare the candidate         | Changesets input derived from the plan, an effective release list checked with `changeset status`, and a local commit prepared with `changeset version` in an isolated checkout. The commit uses the planned release title and contains the app versions and changelogs. Check the lockfile and frozen install, and verify the candidate against the planned versions. The candidate SHA identifies the input to every release image build. |
| Build, push and verify images | One image per affected app, built from the exact candidate and pushed under a tag tied to its SHA. Record the app, version, candidate SHA, image name, candidate tag and digest verified in the destination registry. All planned images must have verified digests before any Git release refs are published.                                                                                                                              |
| Publish Git refs              | A fast-forward of `main` from the expected source SHA and one annotated version tag per released app. Use the title and tag names from the plan. Each tag points to the same release commit and records its app’s image repository and verified digest. Publish `main` and all tags in one atomic Git push on a supporting server.                                                                                                          |
| Publish image aliases         | Immutable per-app version aliases pointing to the verified digests. This registry step follows Git publication.                                                                                                                                                                                                                                                                                                                             |
| Deploy to development         | An automatic deployment of the published image references by digest after release completes.                                                                                                                                                                                                                                                                                                                                                |
| Promote to production         | A manual promotion of the same published digests.                                                                                                                                                                                                                                                                                                                                                                                           |

The API and Nuxt deployments run their images. The Vite image packages the static build from `apps/vite/dist/`. Both environments extract the Vite files from the same verified image digest for CDN delivery. The CDN serves client routes such as `/palette` and sends same-origin API requests to Hono. [Vite deployment and routing](../../README.md#deploy-the-vite-static-build)

## Planned failure and retry behavior

- **Validation, planning or candidate preparation returns an error.** Stop before building release images. A Changesets result that differs from the plan stops candidate preparation.
- **An image build, push or digest check fails.** Keep Git release refs unpublished. For the same candidate, verify any existing matching images and resume the remaining work. A conflicting candidate tag blocks publication.
- **`main` advances before publication.** Replan the still-unreleased range against the new tip. Require fresh build, lint and test results for that source before preparing its candidate.
- **A publication response is interrupted or ambiguous.** Inspect the actual Git refs and registry digests. Resume matching work and report conflicts. If Git publication succeeded and an alias is missing, add the alias from its verified digest.
- **A deployment fails.** Retry with the same published version and digest. Production still requires manual promotion.
