# Prepare a release candidate

Prepare the candidate in the same CI checkout after its workspace build and both parallel lint and test checks pass. This step produces a local commit and the preparation JSON used by the image and publication commands. [Release pipeline](README.md)

## Select and install the source

Run for pushes to the configured stable branch, including squash merges. Set `stable_ref` to the full ref approved by the protected pipeline, typically `refs/heads/main`. From trusted runner event metadata, set `source_ref` to the full triggering ref and `source_sha` to the full lowercase SHA selected for validation. A pull request targeting that branch is ineligible. The CLI also checks the selected source’s Changesets `baseBranch`, which defaults to `main`. [Runner eligibility and inputs](pipeline-example.md)

Use a full clone with all release tags. Run `git fetch --tags origin` in a full clone, or `git fetch --unshallow --tags origin` in a shallow clone. Set `onboarding_sha` to `6e29b1882db8ea40387f56526257fb165c8912d6` for the original app baseline. That commit must be on the source’s first-parent history. Once every deployable app has a verified release on that history, `onboarding_sha` may be unset. [Release planner](release-planner.md)

Work from the repository root. `HEAD` and the local stable branch must both point to `source_sha`. For a detached CI checkout at that revision, create the local branch with `git branch "${stable_ref#refs/heads/}" "$source_sha"` if it is absent. The checkout must have no staged or unstaged changes and no untracked files outside the ignore rules.

Run these blocks in order in a CI shell script from the same checkout. The script exits successfully when there is no release. Keep the JSON and evidence files in the temporary directory outside the checkout. [Git, Node.js and pnpm prerequisites](../../README.md#first-checkout)

```sh
set -eu
: "${stable_ref:?Set the full stable ref approved by the pipeline}"
: "${source_ref:?Set the trusted triggering Git ref}"
: "${source_sha:?Set the selected source SHA}"
test "$source_ref" = "$stable_ref"
test "$(git rev-parse --is-shallow-repository)" = false
test "$(git rev-parse --verify HEAD)" = "$source_sha"
test "$(git rev-parse --verify "$stable_ref")" = "$source_sha"
head_ref=$(git rev-parse --symbolic-full-name --verify HEAD)
case "$head_ref" in
  HEAD|"$stable_ref") ;;
  *) exit 1 ;;
esac
checkout_status=$(git status --porcelain=v1 --untracked-files=all --ignore-submodules=none)
test -z "$checkout_status"
handoff_dir=$(mktemp -d /tmp/goto-release.XXXXXX)

pnpm install --frozen-lockfile
```

The frozen install supplies the workspace dependencies, `vp` and `vpx`, the Changesets libraries and changelog generator, and commitlint for the Git hooks. The release step reuses this installation.

## Validate the source

Build the workspace once to generate the package exports, then run the Vue type checks. Run formatting, lint and native TypeScript checks in parallel with the root unit tests. Both checks must pass before preparation. The pipeline example uses root pnpm scripts for these jobs. [CI/CD pipeline example](pipeline-example.md)

```sh
pnpm exec vp run -r build
pnpm exec vp run -r vue:typecheck

pnpm exec vp check &
lint_pid=$!
pnpm exec vp test run &
test_pid=$!
validation_status=0
wait "$lint_pid" || validation_status=1
wait "$test_pid" || validation_status=1
test "$validation_status" -eq 0
```

## Prepare the candidate

Prepare in place. Preparation rejects existing Changesets inputs and prerelease state in `.changeset` before applying versions. It groups the same history-derived inputs as preview, then assembles them once using the verified checkout’s workspace graph and committed `.changeset/config.json`. The assembled releases must match the eligible apps’ package names, bump types, current versions and expected new versions. Preparation applies that native plan through the Changesets library and formats the app changelogs with Vite+.

The configured Changesets changelog renderer supplies the release notes and dependency notes. Retrying the same plan provides the renderer with the same in-memory Changesets IDs. Preparation verifies that each released app has one entry for its planned version before older entries, preserves the formatted history, and checks that the changelog bytes stay the same after formatting.

The candidate uses `git.identity` from `ci-cd/release.yaml` at the selected source for both author and committer. Publication uses the same identity for annotated tag objects. Both stages use the source commit’s committer timestamp in UTC. Git remote authentication uses the runner’s transport credentials. [Release configuration](release-planner.md#release-configuration)

Stage progress goes to stderr, and a successful invocation writes one JSON object to stdout. Check the exit status before reading the result.

```sh
release() {
  set -- "$@" --source-sha "$source_sha"
  if [ -n "${onboarding_sha:-}" ]; then
    set -- "$@" --onboarding-sha "$onboarding_sha"
  fi
  pnpm exec vpx --silent ci-cd/release.ts "$@"
}
```

### Run preparation

```sh
release --prepare --source-ref "$source_ref" > "$handoff_dir/candidate.json"

candidate_field() {
  node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]' \
    "$handoff_dir/candidate.json" "$1"
}

release_status=$(candidate_field status)
case "$release_status" in
  no-release) exit 0 ;;
  release) ;;
  *) exit 1 ;;
esac
```

A `no-release` result has the planner fields and exits successfully before creating a commit. End the run without handing off an image build.

For `status: release`, the output contains these fields.

| Field                                          | Meaning                                                                                                         |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `preparationDir`                               | Absolute path to the checked-out repository root.                                                               |
| `sourceSha`                                    | Validated source revision and sole parent of the candidate.                                                     |
| `candidateSha`                                 | Exact local commit to build. Preparation advances the attached stable branch or detached `HEAD` to this commit. |
| `releaseCommitSubject`, `releaseCommitMessage` | Release subject and complete message from the plan, including the ordered app/version body.                     |
| `gitTags`                                      | Ordered tag names for later Git publication.                                                                    |
| `apps`                                         | Affected apps in plan order. Each entry has `packageName`, source-relative `directory` and `version`.           |

On preparation failure, stop before image builds and keep stderr for diagnosis. A failure after versioning starts can leave manifest, changelog or index changes. Inspect `git status`, `git diff` and `git diff --cached`. Restore the affected tracked files to `source_sha` in both the index and working tree with `git restore --source="$source_sha" --staged --worktree`, passing those paths after `--`. Remove any newly created changelog you confirm came from the failed attempt. Verify the clean source checkout again before retrying. If the checkout state is uncertain or the remote stable branch has advanced, start a fresh CI run from the trusted source.

### Prepare an explicit hotfix

For an authorized push to a selected maintenance branch, pass the trusted full branch ref and source SHA and the protected hotfix context to the preparation command. The checkout can be attached to the selected maintenance branch or detached at its tip. Preparation checks the plan against the verified release line and checks the local branch tip and pinned base tag object before writing release files. The runner checks the approved selection against the trusted push event. [Trusted context and job eligibility](pipeline-example.md#explicit-hotfix-release)

```sh
pnpm --silent run ci-cd:release --source-sha "$source_sha" \
  --source-ref "$source_ref" --hotfix-context "$hotfix_context" > "$release_dir/preparation.json"
```

Preparation supplies the allocated `hotfix.N` suffix to Changesets and checks that the calculated snapshot releases only the selected app at the planned version. It applies the assembled plan to the checkout. The candidate verification checks the exact app manifest version and changelog entry, preserves earlier changelog history, and verifies the lockfile and all other paths.

The resulting one-parent candidate is checked out with detached `HEAD`. The selected local branch stays at the validated source. The preparation result carries a `hotfix` record with the verified app, base tag and object IDs, branch, source, allocated version, Git tag and candidate SHA. After successful preparation, read the candidate SHA directly from Git and preserve it alongside the original protected context for image and publication verification. A verified no-release result carries the hotfix selection and has no candidate. [Record the hotfix attempt](pipeline-example.md#explicit-hotfix-release)

If preparation fails, follow the same checkout inspection and recovery steps using the selected hotfix source SHA.

## Use the saved handoff

For a release run, pass the saved preparation JSON and the same trusted `source_sha` and `source_ref` to `ci-cd:release:images` from the candidate checkout. The image stage verifies the checkout against the handoff before building the archived candidate and publishing candidate tags. Pass both saved JSON files and the same runner inputs to `ci-cd:release:publish` from that checkout. Keep the saved results and build receipts across retries. For a hotfix, also pass the protected attempt context to both commands. [Commands and runner prerequisites](pipeline-example.md)

The image stage materializes the candidate’s committed bytes, executable modes and symlink targets in a temporary build context rooted at the repository root. It selects each Dockerfile using the source’s release configuration. It reads the candidate’s export attributes in isolation and rejects committed `export-ignore` or `export-subst` rules that apply to an archive entry. The archive uses the raw committed bytes regardless of Git checkout conversions or runner-local attribute settings.
