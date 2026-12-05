# Release planner

The planner is a read-only dry run. It reads committed manifests, workspace and release settings, history and tags using the installed workspace dependencies. It can preview a commit from a dirty checkout. Use the candidate workflow to prepare a local commit from a validated stable branch source. [Prepare a release candidate](release-candidate.md)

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

## Release configuration

Use `ci-cd/release.yaml` to configure app discovery, Dockerfiles, image repository paths, Git identity and additional image inputs. The preview reads these settings from the selected source commit. [Release configuration reference](release-config.md)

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

| Stage                       | What it reads                                                                                                                                        | What it produces                                                                                                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Release history             | Committed app manifests selected by the release configuration at each revision, first-parent history and local tags.                                 | The full manifest package name, baseline SHA, current version and unreleased commits for each deployable app. The range ends at the source SHA and excludes verified release commits.     |
| Image impact                | Each commit’s changes against its first parent and the release configuration, production dependencies and Docker context rules from both revisions.  | A set of affected app names per commit and a reason for each matching path, including the dependency path when relevant.                                                                  |
| Release version calculation | Image-impacting commits after each app’s baseline, their commit message policies, and the selected revision’s Changesets config and workspace graph. | One in-memory changeset per affected app, grouped by app with the highest bump and ordered contributing commits. Changesets assembles the inputs once and supplies the verified versions. |
| Plan output                 | All discovered apps and the calculated release versions.                                                                                             | One JSON object with the source SHA, status and ordered app entries. A release includes the commit subject, full message and ordered Git tags.                                            |

Each app’s baseline is its latest verified first-parent release commit, and that commit’s manifest supplies the current version. Before the first release, the onboarding commit and its manifest supply the baseline and version. For an app introduced after onboarding, the baseline is the introduction commit’s first parent and the initial manifest supplies the current version. This includes the introduction commit in the range. The planner rejects any app whose manifest at the selected source differs from its baseline version and reports the manifest path and both versions.

A verified release has matching annotated tags, a message that declares the app versions, version-only manifest edits and any permitted app changelog edits. Each tag points directly to that commit and carries one `Image: <repository>@sha256:<digest>` annotation. The planner recognizes legacy Git tags in the `<package>-v<version>` format as historical release evidence and also recognizes historical release titles that list the app versions inline. A commit with a release title and unreleased image impact blocks planning if it lacks verified release evidence.

Impact follows file ownership and transitive production dependencies. For example, an edit to the API source affects `@goto/api`, a production edit in `packages/domain/palette-ssr` affects `@goto/nuxt-app`, and a shared production UI edit reaches both hosts. Shared build inputs such as `pnpm-lock.yaml` can affect every app. The default rules exclude identified documentation, tests, Storybook-only files, E2E apps and release orchestration. A squash commit is evaluated once against its parent.

Each side of a change uses its own committed Docker context rules. The ignore file at `<selected Dockerfile>.dockerignore` takes precedence over the root `.dockerignore`, including when the Dockerfile-specific file is empty. The planner uses the pinned Moby matcher port in `@e2b/dockerfile-utils` for repository-relative paths, parent-directory matches and ordered negation. Ignore files must be committed as regular files. An edit to the selected Dockerfile or its active ignore file can affect its apps even when Docker excludes the file from the context. An included file with unknown ownership and no explicit app assignment can affect every app whose context includes it. [Docker build context rules](https://docs.docker.com/build/concepts/context/#dockerignore-files)

For each commit with unreleased image impact, the planner reads that commit’s tracked `.commitlintrc.json`. The repository uses `@commitlint/config-conventional` today, and the planner uses it by default when the file is absent. It also supports `@commitlint/config-angular` for historical commits. Classification uses the preset’s parser and type rules with supported `type-enum`, `subject-exclamation-mark` and conventional `parserPreset` overrides. Other commitlint checks, such as line lengths, belong to the Git hooks. An invalid config or unsupported message at an image-impacting commit stops planning. [Current commitlint configuration](../../.commitlintrc.json)

A breaking change proposes a major bump. Under the current preset, either a header `!` (such as `feat(api)!: remove the legacy route`) or a `BREAKING CHANGE` footer marks a breaking change. Historical Angular rules default to requiring the footer for a breaking change and omit `chore` from the allowed types. When a historical `subject-exclamation-mark` override permits or requires `!`, an allowed `!` header also proposes a major bump. Other `feat` commits propose a minor bump and remaining allowed types propose a patch bump. The highest bump applies per app.

Changes to `tooling/vueTsc.cjs` affect apps whose production tasks invoke it. The app Dockerfiles start the package’s `build` task, and the planner uses that entry point for earlier revisions too. It follows literal `vp run` calls from committed manifest scripts and `vite.config.ts` tasks. Supported forms include simple `&&` command chains, qualified workspace tasks, static `dependsOn` arrays, and Nuxt’s `--filter "<package>^..."` selector. The selector follows workspace links in `dependencies`, `devDependencies` and `peerDependencies`. If a task reaches a package outside the app’s production dependency graph, the reason records the task’s package path.

The planner reads the configuration as data and reports explicitly referenced tasks it cannot resolve. When adding a production task that uses the helper, keep the `node` invocation in a literal command at the package directory, reachable through the forms above. Dynamic config, shell wrappers and custom task working directories fall outside this resolution.

Preview loads the workspace graph and `.changeset/config.json` from committed metadata at the selected revision. If the revision predates that config file, preview uses the installed Changesets defaults with private package versioning enabled and private package tagging disabled. Invalid committed configuration fails planning. The assembled releases must match the apps selected by image impact, their manifest identities, bumps, current versions and expected new versions.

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

New hotfix tags record `Hotfix-Impact-Policy: 2` alongside the image reference. The planner uses the original image-impact rules for published hotfix tags without a policy field. Fresh plans and unpublished attempts always use the current rules. When resuming a published attempt, the publisher requires the exact verified tag object on the remote before repairing its image alias.

The source manifest must carry the last verified version, or the stable base version before the first hotfix. A fresh plan returns `release` with the next `version` and `gitTag` when the selected app has unreleased image impact. The same image-impact rules apply as for stable planning. At the base, at an already published candidate, or after changes without selected-app image impact, the plan returns `no-release`.

A saved attempt retains the protected context, selected source and branch, exact candidate Git object and preparation result. Handoff verification reconstructs the selection from the protected inputs and Git. It reuses the original version for a verified unpublished candidate while the branch still points at its source. It also verifies the same candidate and version when the matching tag and candidate are on the selected branch, including after later commits. An advanced branch without that publication or conflicting published evidence requires a fresh plan or resolution of the conflict.

Preparation verifies the plan against the trusted selection and active branch bindings. Changesets assembles the allocated version as a snapshot and updates the selected app's manifest and changelog. Preparation leaves the one-parent candidate at detached `HEAD` with the selected branch still at the source. The image and publication commands verify the hotfix record against the protected attempt context and Git, and bind the record to the candidate staging tag and its verified digest. [Save the protected attempt context](pipeline-example.md#explicit-hotfix-release)

Planning reads the trusted snapshot and assigns a version. Publication rechecks the trusted branch binding and the server's branch and tag refs. The selected branch advance and creation of the annotated version tag happen in one atomic push. A competing branch that loses the version tag race keeps its original tip. The image alias uses the verified digest after Git publication is confirmed. [Git publication](README.md#git-publication) · [Image version aliases](README.md#image-version-aliases)

Carry the source fix forward to the stable branch through the usual integration workflow. Keep the hotfix version and release metadata on the maintenance branch so the next stable release calculates its version from the integrated change.
