# Release configuration (`ci-cd/release.yaml`)

The release commands read the tracked `ci-cd/release.yaml` as a regular file at the selected source SHA. The planner evaluates each change using the settings committed on each side of the first-parent diff. Image builds select their Dockerfiles using the source settings and build from the repository root of the exact candidate commit. [Current configuration](../release.yaml)

The checked-in file uses all the defaults below. If the file is absent, the release commands use those defaults. If the file is present, set `schemaVersion` to the number `1`. The other settings are optional except for the fields required inside `git.identity` and each `impact.appInputs` entry. Unknown keys and invalid values fail validation. An empty list `[]` replaces the default list with an empty one.

| Property                   | Default                      | Meaning                                                                                                                                                                                                               |
| -------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`            | `1`                          | Required in a present file. Selects the configuration schema. This is independent of app versions.                                                                                                                    |
| `apps`                     | See its fields below         | Mapping that controls app discovery.                                                                                                                                                                                  |
| `apps.include`             | `['apps/*']`                 | Directory patterns that enroll apps with a committed `package.json`. The default finds direct children of `apps/`.                                                                                                    |
| `apps.exclude`             | `['apps/*-e2e']`             | Directory patterns that remove apps from discovery. Exclusions take precedence over includes.                                                                                                                         |
| `images`                   | See its fields below         | Mapping that controls Dockerfile selection and image repository paths.                                                                                                                                                |
| `images.dockerfile`        | `'{appDir}/Dockerfile'`      | Repository-relative file path. Use `{appDir}` once as a whole path segment to insert the discovered app directory, or give a literal path to use the same file for every app.                                         |
| `images.repositories`      | `{}`                         | Overrides keyed by full manifest package name. Each value is a lowercase path beneath the registry namespace, such as `web/portal`. With no override, the release uses the package name with its leading `@` removed. |
| `git`                      | See its fields below         | Mapping for Git metadata on release commits and annotated tags.                                                                                                                                                       |
| `git.identity`             | The `name` and `email` below | Identity used for the candidate author and committer and for the annotated tagger. Supply both fields together when overriding it.                                                                                    |
| `git.identity.name`        | `Goto Release`               | Git display name. Use a name without surrounding whitespace, control characters or angle brackets.                                                                                                                    |
| `git.identity.email`       | `release@goto-vue.invalid`   | Git email address in plain `name@example.invalid` form.                                                                                                                                                               |
| `impact`                   | See its fields below         | Mapping for additional image inputs beyond the built-in impact rules.                                                                                                                                                 |
| `impact.sharedInputs`      | `[]`                         | File paths or patterns that affect every discovered app whose Docker context includes the matching file.                                                                                                              |
| `impact.appInputs`         | `[]`                         | List of mappings that assign extra image inputs to selected apps. Each entry requires `apps` and `paths`.                                                                                                             |
| `impact.appInputs[].apps`  | Required per entry           | Directory patterns that select discovered apps, such as `apps/api`. Use directories as selectors for these rules.                                                                                                     |
| `impact.appInputs[].paths` | Required per entry           | Repository-relative paths or file patterns that affect the selected apps when their Docker contexts include the matching files. These paths start at the repository root.                                             |

## App discovery and image destinations

Discovery matches the directory containing a committed, regular `package.json`. Keep discovered apps in `pnpm-workspace.yaml` so Changesets can version them. The checked-in settings discover `apps/api`, `apps/nuxt` and `apps/vite`, and exclude the `apps/nuxt-e2e` and `apps/vite-e2e` directories.

The checked-in image settings select `apps/api/Dockerfile`, `apps/nuxt/Dockerfile` and `apps/vite/Dockerfile`. With the runner’s `--registry-namespace registry.example/team`, their image repositories are `registry.example/team/goto/api`, `registry.example/team/goto/nuxt-app` and `registry.example/team/goto/vite-app`. Override values supply only the path appended to the runner’s namespace. Each discovered app needs a distinct repository. [Runner setup and retries](pipeline-example.md#runner-setup-and-retries)

## Path patterns and image impact

Use repository-relative POSIX paths with `/` separators and quote globs in YAML. `*` matches within one path segment and `**` spans directory levels. Use `apps.exclude` to exclude discovered directories. The app selectors in `impact.appInputs[].apps` match directories, while `impact.sharedInputs` and `impact.appInputs[].paths` match changed files. Paths with a leading `/`, `.` or `..` segments, or `!` at the start of a pattern are invalid.

For example, `impact.sharedInputs: ['build-support/**']` makes a change to `build-support/runtime.json` affect every app whose Docker context contains it. If `impact.appInputs` assigns `shared/portal-assets/**` to a portal app, a change to an unowned file there is assigned to that app. Normal file ownership and dependency rules still apply, so an app can be affected through those rules even when another app has an explicit assignment.

Explicit inputs can include paths the planner normally treats as documentation or tooling. They still follow Docker’s ignore rules. When `<selected Dockerfile>.dockerignore` exists, the planner uses it in place of the root `.dockerignore`, even if it is empty. The selected Dockerfile and its active ignore file are build controls and can affect their app even when excluded from the ordinary context. [How the planner maps image impact](release-planner.md#from-git-history-to-json)

A change to `ci-cd/release.yaml` can contribute to a release bump if it changes an app’s effective enrollment, Dockerfile, image repository or input rules. Formatting changes, unused overrides and Git identity changes produce no image impact on their own. Uncommitted edits are ignored when previewing a source SHA.

## Example with a service outside `apps/`

This configuration keeps the existing `apps/` discovery and also enrolls apps under `services/<region>/<app>`. For `services/eu/portal` with manifest name `@example/portal`, it selects `services/eu/portal/Dockerfile` and sends the image to `registry.example/team/web/portal` when the runner supplies `registry.example/team`. Add `services/*/*` to the workspace’s `packages` list as well.

```yaml
schemaVersion: 1

apps:
  include:
    - 'apps/*'
    - 'services/*/*'
  exclude:
    - 'apps/*-e2e'
    - 'services/*/*-e2e'

images:
  dockerfile: '{appDir}/Dockerfile'
  repositories:
    '@example/portal': web/portal

git:
  identity:
    name: Example Release
    email: release@example.invalid

impact:
  sharedInputs:
    - 'build-support/**'
  appInputs:
    - apps:
        - 'services/*/portal'
      paths:
        - 'shared/portal-assets/**'
        - 'shared/portal-theme.json'
```

## Settings outside this file

The selected commit’s `.changeset/config.json` supplies the stable branch through `baseBranch`, which defaults to `main`. Commit message classification uses the `.commitlintrc.json` from each image-impacting commit. The current repository preset is `@commitlint/config-conventional`. [Release planner](release-planner.md#from-git-history-to-json)

The runner supplies the authorized source ref and SHA, registry namespace, Git and registry credentials, and hotfix selection and ownership data. [Pipeline example](pipeline-example.md#runner-setup-and-retries)
