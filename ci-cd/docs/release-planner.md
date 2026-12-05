# Release planner

The planner is a read-only dry run. It uses the installed workspace dependencies and reads committed app manifests, history and tags from local Git. It can preview a commit from a dirty checkout. Use the candidate workflow to prepare a local commit from a validated `main` source. [Prepare a release candidate](release-candidate.md)

## Run the planner

Install the locked workspace dependencies and use a full Git checkout with all release tags. Run `git fetch --tags origin` in a full clone or `git fetch --unshallow --tags origin` in a shallow clone to get the history and tags. [Workspace setup](../../README.md#first-checkout)

From the workspace root, preview a release from `HEAD`. The Phase 7 closeout commit is the onboarding baseline for the three apps, which had version `0.0.0` at that point.

```sh
pnpm exec vp run ci-cd:plan --onboarding-sha 6e29b1882db8ea40387f56526257fb165c8912d6
```

Use `--source-sha` to pin a source. Both SHA arguments accept full lowercase commit SHAs. The onboarding SHA must be on the source’s first-parent history. Once every deployable app has a verified release on that history, `--onboarding-sha` is optional.

Vite+ adds task headers to the local preview. For JSON-only stdout in CI, run the planner directly with the SHA of the commit being evaluated. This reproducible example uses the CLI from the working checkout and pins the version-calculation commit as its source.

```sh
pnpm exec vpx --silent ci-cd/release.ts \
  --source-sha 22c2dd735366e35f4288d67f7df2f44595dff4b8 \
  --onboarding-sha 6e29b1882db8ea40387f56526257fb165c8912d6 > /tmp/release-plan.json
```

`if (import.meta.main)` starts the CLI when this file is executed directly, so code can import `createReleasePlan` without starting the CLI.

## From Git history to JSON

```mermaid
flowchart TD
    Input["Source SHA, onboarding SHA if needed, local history and tags"]
    Input --> History["Read release history for each app"]
    History --> Impact["Map each commit to affected images"]
    Impact --> Versions["Calculate the highest bump for each app"]
    Versions --> Changed{"Does any app need a bump?"}
    Changed -->|Yes| Release["Release plan with versions, commit message and tags"]
    Changed -->|No| Empty["No-release plan with empty release fields"]
```

| Stage                       | What it reads                                                                                                                           | What it produces                                                                                                                                                                      |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release history             | Committed manifests under `apps/*/package.json` at the source, excluding `*-e2e` directories, plus first-parent history and local tags. | The full manifest package name, baseline SHA, current version and unreleased commits for each deployable app. The range ends at the source SHA and excludes verified release commits. |
| Image impact                | Each commit’s changes against its first parent and the production workspace dependencies from both revisions.                           | A set of affected app names per commit and a reason for each matching path, including the dependency path when relevant.                                                              |
| Release version calculation | Image-impacting commits after each app’s own baseline and their Conventional Commits messages.                                          | The highest bump, proposed version and contributing commits per affected app. The Changesets assembler computes the proposed versions from in-memory changesets.                      |
| Plan output                 | All discovered apps and the calculated release versions.                                                                                | One JSON object with the source SHA, status and ordered app entries. A release includes the commit subject, full message and ordered Git tags.                                        |

Each app’s baseline is its latest verified first-parent release commit, and that commit’s manifest supplies the current version. Before the first release, the onboarding commit and its manifest supply the baseline and version. For an app introduced after onboarding, the baseline is the introduction commit’s first parent and the initial manifest supplies the current version. This includes the introduction commit in the range.

A verified release has matching annotated tags, a message that declares the app versions, version-only manifest edits and any permitted app changelog edits. Each tag points directly to that commit and carries one `Image: <repository>@sha256:<digest>` annotation. The planner recognizes legacy Git tags in the `<package>-v<version>` format as historical release evidence and also recognizes historical release titles that list the app versions inline. A commit with a release title and unreleased image impact blocks planning if it lacks verified release evidence.

Impact follows file ownership and transitive production dependencies. For example, an edit to the API source affects `@goto/api`, a production edit in `packages/domain/palette-ssr` affects `@goto/nuxt-app`, and a shared production UI edit reaches both hosts. Shared build inputs such as `pnpm-lock.yaml` can affect every app. Identified documentation, tests, Storybook-only files, E2E apps and release orchestration are excluded from image impact. A squash commit is evaluated once against its parent.

A `!` in the Conventional Commits header or a recognized `BREAKING CHANGE` footer proposes a major bump. Other image-impacting `feat` commits propose a minor bump, and the remaining supported types, including `chore`, propose a patch bump. The highest applies per app. An unparseable or unsupported commit message blocks planning when the commit affects an app’s unreleased image inputs.

## Read the result

- `sourceSha` is the commit evaluated. `status` is `release` or `no-release`.
- `apps` lists every deployable app in package-name order, with `packageName`, `baselineSha`, `currentVersion`, `proposedVersion`, `bump` and `contributions`. Each contribution records the commit `sha`, its `subject` and the impact `reasons`. Entries for apps with no bump have `null` for `proposedVersion` and `bump` and `[]` for `contributions`.
- `releaseCommitSubject` is `chore: release 1 app` or `chore: release N apps`. `releaseCommitMessage` includes the subject, a blank line and one `<package>:v<version>` entry per app. The `gitTags` use `<package>-<version>`. Both lists use full package names in package-name order. A `no-release` plan sets both commit fields to `null` and `gitTags` to `[]`.

The pinned example proposes `0.0.0` → `0.1.0` for all three apps. The two contributing feature commits, `0bebd41` and `22c2dd7`, changed `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`. Those paths appear as `workspace` reasons for each app. The resulting `releaseCommitMessage` is shown below.

```text
chore: release 3 apps

@goto/api:v0.1.0
@goto/nuxt-app:v0.1.0
@goto/vite-app:v0.1.0
```

The corresponding `gitTags` are listed below.

```text
@goto/api-0.1.0
@goto/nuxt-app-0.1.0
@goto/vite-app-0.1.0
```

The commit hook enforces a separate 100-character limit per body line. Each release line holds the full package name and version, so an unusually long package identifier can exceed that limit.

Set `--source-sha` to `6e29b1882db8ea40387f56526257fb165c8912d6`, the same commit as `--onboarding-sha`, to reproduce a successful `no-release` plan.

The direct command writes one JSON object to stdout and exits `0` for either outcome. Stage progress and completion go to stderr. Invalid input or a planning failure, such as missing required onboarding or incomplete tagged release evidence, prints a diagnostic to stderr and exits `1` without plan JSON on stdout. In CI, check the exit status before reading the file.

## Hotfix versions

The release CLI supports an explicit hotfix from planning through Git publication and image version alias verification. For a read-only preview, use the selected source and branch with the runner’s protected preparation context. [Trusted context and job eligibility](pipeline-example.md#explicit-hotfix-release)

```sh
pnpm exec vpx --silent ci-cd/release.ts --source-sha "$source_sha" \
  --source-ref "$source_ref" --hotfix-context "$hotfix_context"
```

A hotfix uses the next patch version after its published stable base and adds a one-based `-hotfix.N` suffix. Successive published fixes for the same app and target patch increment `N`. The following example shows how the manifest version appears in both the Git tag and the image version alias.

| Release               | Manifest version | Git tag                         | Image version alias                                  |
| --------------------- | ---------------- | ------------------------------- | ---------------------------------------------------- |
| Published stable base | `1.4.2`          | `@goto/vite-app-1.4.2`          | `registry.example/team/goto/vite-app:1.4.2`          |
| First hotfix          | `1.4.3-hotfix.1` | `@goto/vite-app-1.4.3-hotfix.1` | `registry.example/team/goto/vite-app:1.4.3-hotfix.1` |
| Second hotfix         | `1.4.3-hotfix.2` | `@goto/vite-app-1.4.3-hotfix.2` | `registry.example/team/goto/vite-app:1.4.3-hotfix.2` |

The planner takes one app's published stable tag and pinned annotated tag object SHA, a full `refs/heads/` branch ref and the source SHA. The trusted runner supplies the active branch bindings independently of the request, with one branch per app and target patch. It also supplies a full checkout whose branch and release tag refs represent the published state. For a fresh plan, the selected source SHA must equal that branch tip. The separate maintenance branch can use any valid name. The returned plan records the app, target patch, selected branch and source SHA, plus both the base tag object and release commit SHAs.

The planner starts at `.1` and walks published releases for the selected app and target patch in first-parent order after the stable base. The counters must form a consecutive numeric sequence. Each counter requires a direct annotated tag bearing the image reference, a single-parent release commit with the exact app and version, and only the allowed manifest and changelog changes. An off-line tag, missing tag, or conflict in that evidence blocks allocation.

The source manifest must carry the last verified version, or the stable base version before the first hotfix. A fresh plan returns `release` with the next `version` and `gitTag` when the selected app has unreleased image impact. The same image-impact rules apply as for stable planning. At the base, at an already published candidate, or after changes without selected-app image impact, the plan returns `no-release`.

A saved attempt retains the protected context, selected source and branch, exact candidate Git object and preparation result. Handoff verification reconstructs the selection from the protected inputs and Git. It reuses the original version for a verified unpublished candidate while the branch still points at its source. It also verifies the same candidate and version when the matching tag and candidate are on the selected branch, including after later commits. An advanced branch without that publication or conflicting published evidence requires a fresh plan or resolution of the conflict.

Preparation verifies the plan against the trusted selection and active branch bindings. Changesets updates the selected app's manifest and changelog, and preparation leaves the one-parent candidate at detached `HEAD` with the selected branch still at the source. The image and publication commands verify the hotfix record against the protected attempt context and Git, and bind the record to the candidate staging tag and its verified digest. [Save the protected attempt context](pipeline-example.md#explicit-hotfix-release)

Planning reads the trusted snapshot and assigns a version. Publication rechecks the trusted branch binding and the server's branch and tag refs. The selected branch advance and creation of the annotated version tag happen in one atomic push. A competing branch that loses the version tag race keeps its original tip. The image alias uses the verified digest after Git publication is confirmed. [Git publication](README.md#git-publication) · [Image version aliases](README.md#image-version-aliases)

Carry the source fix forward to `main` through the usual integration workflow. Keep the hotfix version and release metadata on the selected branch so the next stable release on `main` calculates its version from the integrated change.
