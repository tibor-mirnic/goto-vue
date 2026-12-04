# App release process

The read-only planner is available today. It previews which of `@goto/api`, `@goto/nuxt-app` and `@goto/vite-app` need a version bump and produces a JSON plan. The pipeline below describes the planned steps for building, publishing and deploying those releases. [Run the release planner](release-planner.md)

Build the app images and verify Vite static delivery, Hono and Nuxt SSR together on your machine. [Run the local Compose stack](local-stack.md)

## Planned pipeline

```mermaid
flowchart TD
    Source["Select the source commit from the main run"]
    Source --> Install["Install workspace dependencies and tools"]
    Install --> Lint["Lint"]
    Install --> Test["Test"]
    Checks{"Did lint and test pass?"}
    Lint --> Checks
    Test --> Checks
    Checks -->|No| ValidationFailed["Stop before build and release"]
    Checks -->|Yes| Build["Build the source revision"]
    Build --> BuildPassed{"Did build pass?"}
    BuildPassed -->|No| BuildFailed["Stop before release"]
    BuildPassed -->|Yes| Plan["Calculate the release plan"]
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

Install workspace dependencies and tools once for the selected source SHA. Lint and test run in parallel after install. Build starts after both pass, release starts after build passes, and a completed release triggers deployment. On isolated runners, downstream jobs restore the installed workspace or tooling from a job artifact. A package-manager cache supplies package files and still requires an install.

Release runs for direct commits and squash merges on `main` and uses the build and check results for that source SHA. The runner maps its trusted event ref to the full Git ref `refs/heads/main`. Use the ref that triggered the run. Feature, fix and pull request runs are ineligible, even when a pull request targets `main`.

Prepare the candidate in the existing CI checkout, with the tools from install. For a release plan with apps to version, `HEAD` must equal the planned source SHA and the checkout must be free of staged changes, unstaged changes and untracked files outside Git’s ignore rules. For a detached checkout, supply the trusted `refs/heads/main` run ref and make the local `main` branch resolve to that SHA so Changesets can find its base. A successful Changesets status check leaves the generated inputs for versioning. Failed preparation removes the files it created. Candidate preparation is local, with remote Git publication gated on verification of every image digest.

| Step                          | What it produces                                                                                                                                                                                                                                                                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install                       | The installed workspace and pinned tools for the source SHA, available to downstream jobs.                                                                                                                                                                                                                                                     |
| Lint                          | Workspace formatting, lint and type check results for the same SHA.                                                                                                                                                                                                                                                                            |
| Test                          | Test results for the same SHA.                                                                                                                                                                                                                                                                                                                 |
| Build                         | Build results for the source SHA using the workspace build tasks.                                                                                                                                                                                                                                                                              |
| Plan                          | A read-only JSON plan with app versions, contributing commits, the release commit subject and full message, and ordered Git tags. A `no-release` result completes the run before candidate creation.                                                                                                                                           |
| Prepare the candidate         | Generate the planned Changesets input, verify the effective release list with `changeset status` and run `changeset version` in the existing release checkout. Verify the planned versions, app changelogs and unchanged lockfile. Commit with the exact release message. The candidate SHA identifies the input to every release image build. |
| Build, push and verify images | One image per affected app, built from the exact candidate and pushed under a tag tied to its SHA. Record the app, version, candidate SHA, image name, candidate tag and digest verified in the destination registry. All planned images must have verified digests before any Git release refs are published.                                 |
| Publish Git refs              | A fast-forward of `main` from the expected source SHA and one annotated version tag per released app. Use the tag names from the plan. Each tag points to the same release commit and records its app’s image repository and verified digest. Publish `main` and all tags in one atomic Git push on a supporting server.                       |
| Publish image aliases         | Immutable per-app version aliases pointing to the verified digests. This registry step follows Git publication.                                                                                                                                                                                                                                |
| Deploy to development         | An automatic deployment of the published image references by digest after release completes.                                                                                                                                                                                                                                                   |
| Promote to production         | A manual promotion of the same published digests.                                                                                                                                                                                                                                                                                              |

The API and Nuxt deployments run their images. The Vite image packages the static build from `apps/vite/dist/`. Both environments extract the Vite files from the same verified image digest for CDN delivery. The CDN serves client routes such as `/palette` and sends same-origin API requests to Hono. [Vite deployment and routing](../../README.md#deploy-the-vite-static-build)

## Planned failure and retry behavior

- **Install, validation, build, planning or candidate preparation returns an error.** Stop before building release images. A Changesets result that differs from the plan stops candidate preparation.
- **An image build, push or digest check fails.** Keep Git release refs unpublished. For the same candidate, verify any existing matching images and resume the remaining work. A conflicting candidate tag blocks publication.
- **`main` advances before publication.** Run install, lint and test, then build for the new tip before preparing its candidate. Replan the full still-unreleased range.
- **A publication response is interrupted or ambiguous.** Inspect the actual Git refs and registry digests. Resume matching work and report conflicts. If Git publication succeeded and an alias is missing, add the alias from its verified digest.
- **A deployment fails.** Retry with the same published version and digest. Production still requires manual promotion.
