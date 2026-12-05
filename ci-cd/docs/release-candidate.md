# Prepare a release candidate

Prepare the candidate in the same CI checkout after its workspace build and both parallel lint and test checks pass. This step produces a local commit and the preparation JSON used by the image and publication commands. [Release pipeline](README.md)

## Select and install the source

Run for pushes to `main`, including squash merges. From trusted runner event metadata, set `source_ref` to the full triggering ref and `source_sha` to the full lowercase SHA selected for validation. Require `refs/heads/main`. A pull request targeting `main` is ineligible.

Use a full clone with all release tags. Run `git fetch --tags origin` in a full clone, or `git fetch --unshallow --tags origin` in a shallow clone. Set `onboarding_sha` to `6e29b1882db8ea40387f56526257fb165c8912d6` for the original app baseline. That commit must be on the source’s first-parent history. Once every deployable app has a verified release on that history, `onboarding_sha` may be unset. [Release planner](release-planner.md)

Work from the repository root. `HEAD` and the unambiguous local `main` branch must both point to `source_sha`. For a detached CI checkout at the trusted `main` revision, create the local branch with `git branch main "$source_sha"` if it is absent and pass the triggering ref to preparation. The checkout must have no staged or unstaged changes and no untracked files outside the ignore rules.

Run these blocks in order in a CI shell script from the same checkout. The script exits successfully when there is no release. Keep the JSON and evidence files in the temporary directory outside the checkout. [Git, Node.js and pnpm prerequisites](../../README.md#first-checkout)

```sh
set -eu
: "${source_ref:?Set the trusted triggering Git ref}"
: "${source_sha:?Set the selected source SHA}"
test "$source_ref" = refs/heads/main
test "$(git rev-parse --is-shallow-repository)" = false
test "$(git rev-parse --verify HEAD)" = "$source_sha"
test "$(git rev-parse --symbolic-full-name --verify main)" = refs/heads/main
test "$(git rev-parse --verify refs/heads/main)" = "$source_sha"
head_ref=$(git rev-parse --symbolic-full-name --verify HEAD)
case "$head_ref" in
  HEAD|refs/heads/main) ;;
  *) exit 1 ;;
esac
checkout_status=$(git status --porcelain=v1 --untracked-files=all --ignore-submodules=none)
test -z "$checkout_status"
handoff_dir=$(mktemp -d /tmp/goto-release.XXXXXX)

pnpm install --frozen-lockfile
```

The frozen install supplies the workspace dependencies, `vp` and `vpx`, the Changesets CLI and its planner dependencies, and commitlint for the Git hooks. Preparation uses the installed Changesets CLI to check and apply versions and the Vite+ formatter to format changelogs. The release step reuses this installation.

## Validate the source

Build the workspace once to generate the package exports, then run the Vue type checks. Run formatting, lint and native TypeScript checks in parallel with the root unit tests, including the CI/CD tests. Both checks must pass before preparation. The pipeline example uses root pnpm scripts for these jobs. The commands below also work with the pinned reproduction revision. [CI/CD pipeline example](pipeline-example.md)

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

Prepare in place. Stage progress goes to stderr, and a successful invocation writes one JSON object to stdout. Check the exit status before reading the result.

```sh
release() {
  set -- "$@" --source-sha "$source_sha"
  if [ -n "${onboarding_sha:-}" ]; then
    set -- "$@" --onboarding-sha "$onboarding_sha"
  fi
  pnpm exec vpx --silent ci-cd/release.ts "$@"
}
```

### Save evidence for a disposable reproduction

For a disposable reproduction, use a remote initialized from a full source clone with its tags. Source `b5795b687dfee06a887c3f40d5c4b5039d896659` and the original onboarding SHA plan version `0.1.0` for `@goto/api`, `@goto/nuxt-app` and `@goto/vite-app`. Record the exit status and logs for the single install, workspace build and both parallel checks for that source. Save the read-only plan and refs before preparation.

This reproduction runs the CLI from the pinned source checkout, so its plan and preparation JSON use the historical Git tag names, such as `@goto/vite-app-v0.1.0`.

```sh
release > "$handoff_dir/plan.json"
git for-each-ref --format='%(objectname) %(refname)' refs/tags > "$handoff_dir/local-tags.before"
git ls-remote --sort=refname --refs origin refs/heads/main 'refs/tags/*' > "$handoff_dir/remote-refs.before"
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

| Field                                          | Meaning                                                                                                    |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `preparationDir`                               | Absolute path to the checked-out repository root.                                                          |
| `sourceSha`                                    | Validated source revision and sole parent of the candidate.                                                |
| `candidateSha`                                 | Exact local commit to build. Preparation advances attached local `main` or detached `HEAD` to this commit. |
| `releaseCommitSubject`, `releaseCommitMessage` | Release subject and complete message from the plan, including the ordered app/version body.                |
| `gitTags`                                      | Ordered tag names for later Git publication.                                                               |
| `apps`                                         | Affected apps in plan order. Each entry has `packageName`, source-relative `directory` and `version`.      |

On preparation failure, stop before image builds and keep stderr for diagnosis. Preparation attempts to remove the Changesets input files it created. A failure after versioning starts can leave manifest, changelog or index changes. Inspect `git status`, `git diff` and `git diff --cached`. Restore the identified tracked paths to `source_sha` in both the index and working tree with `git restore --source="$source_sha" --staged --worktree`, passing those paths after `--`. Remove any confirmed leftover generated files. Verify the clean source checkout again before retrying. If the checkout state is uncertain or remote `main` has advanced, start a fresh CI run from the trusted source.

### Prepare an explicit hotfix

For an authorized push to a selected maintenance branch, pass the trusted full branch ref and source SHA and the protected hotfix context to the preparation command. The checkout can be attached to the selected maintenance branch or detached at its tip. Preparation checks the plan against the verified release line and checks the local branch tip and pinned base tag object before writing release files. The runner checks the approved selection against the trusted push event. [Trusted context and job eligibility](pipeline-example.md#explicit-hotfix-release)

```sh
pnpm --silent run ci-cd:release --source-sha "$source_sha" \
  --source-ref "$source_ref" --hotfix-context "$hotfix_context" > "$release_dir/preparation.json"
```

The same installed Changesets CLI checks the single-app patch plan and adds the allocated suffix using calculated snapshot versioning. Preparation sets the pinned source as the Changesets comparison point and enables calculated versions in the local config for the duration of the relevant command. It restores the original config bytes afterward. The candidate verification checks the exact app manifest version and changelog entry, preserves earlier changelog history, and verifies the lockfile and all other paths.

The resulting one-parent candidate is checked out with detached `HEAD`. The selected local branch stays at the validated source. The preparation result carries a `hotfix` record with the verified app, base tag and object IDs, branch, source, allocated version, Git tag and candidate SHA. After successful preparation, read the candidate SHA directly from Git and preserve it alongside the original protected context for image and publication verification. A verified no-release result carries the hotfix selection and has no candidate. [Record the hotfix attempt](pipeline-example.md#explicit-hotfix-release)

On failure, preparation removes its generated Changesets input and restores its temporary config when the file still matches the override it wrote. Inspect and restore any partial versioning output before retrying.

## Use the saved handoff

For a release run, pass the saved preparation JSON and the same trusted `source_sha` to `ci-cd:release:images` from the candidate checkout. The image stage verifies the checkout against the handoff before building the archived candidate and publishing candidate tags. Pass both saved JSON files to `ci-cd:release:publish` from that same checkout. Keep the saved results and build receipts across retries. For a hotfix, pass the selected branch and protected attempt context to both commands. [Commands and runner prerequisites](pipeline-example.md)

## Check the handoff in the disposable reproduction

Pass the image build’s selected revision to `check_candidate`. It must match the returned SHA and the clean checkout at `preparationDir`. The commit’s sole parent must be the validated source. A failing check stops the build.

```sh
check_candidate() {
  expected_sha=$(candidate_field candidateSha) || return 1
  if [ "$1" != "$expected_sha" ]; then
    echo 'Image source must be the returned candidate SHA' >&2
    return 1
  fi
  preparation_dir=$(candidate_field preparationDir) || return 1
  candidate_source=$(candidate_field sourceSha) || return 1
  current_dir=$(pwd -P) || return 1
  current_head=$(git rev-parse --verify 'HEAD^{commit}') || return 1
  candidate_parents=$(git rev-list --parents -n 1 "$1") || return 1
  checkout_status=$(git status --porcelain=v1 --untracked-files=all --ignore-submodules=none) || return 1
  test "$current_dir" = "$preparation_dir" &&
    test "$candidate_source" = "$source_sha" &&
    test "$current_head" = "$1" &&
    test "$candidate_parents" = "$1 $source_sha" &&
    test -z "$checkout_status"
}

image_sha=$(candidate_field candidateSha)
check_candidate "$image_sha"
```

To inspect the image build context in the disposable reproduction, archive the full repository tree at `image_sha`. This includes the versioned manifests and excludes ignored output left by source validation. The image stage uses the extracted repository root as the Docker context and selects `<directory>/Dockerfile` for each returned app. [App Dockerfiles and local image builds](local-stack.md)

```sh
git archive --format=tar --output="$handoff_dir/context.tar" "$image_sha"
mkdir "$handoff_dir/context"
tar -xf "$handoff_dir/context.tar" -C "$handoff_dir/context"
```

## Verify the disposable reproduction

Use the source commit as the wrong image revision. The check must report `Image source must be the returned candidate SHA`. Repeat with the returned SHA, then compare the candidate commit, versions and refs with the saved plan and snapshots. Review the printed changelog entries against the contributing subjects in `plan.json`.

```sh
if check_candidate "$source_sha"; then
  echo 'The check accepted the wrong image source' >&2
  exit 1
fi
check_candidate "$image_sha"

node --input-type=module - "$handoff_dir/plan.json" "$handoff_dir/candidate.json" <<'NODE'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const [plan, candidate] = process.argv.slice(2).map((path) => JSON.parse(readFileSync(path, 'utf8')));
const { candidateSha, sourceSha } = candidate;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
assert.equal(plan.sourceSha, sourceSha);
const commit = git('cat-file', 'commit', candidateSha);
assert.equal(commit.slice(commit.indexOf('\n\n') + 2), `${plan.releaseCommitMessage}\n`);
assert.equal(git('show', '-s', '--format=%s', candidateSha).trimEnd(), plan.releaseCommitSubject);
assert.equal(candidate.releaseCommitSubject, plan.releaseCommitSubject);
assert.equal(candidate.releaseCommitMessage, plan.releaseCommitMessage);
assert.deepEqual(candidate.gitTags, plan.gitTags);
git('diff', '--quiet', sourceSha, candidateSha, '--', 'pnpm-lock.yaml');

const expectedApps = plan.apps.filter((app) => app.proposedVersion !== null);
assert.deepEqual(
  candidate.apps.map(({ packageName, version }) => [packageName, version]),
  expectedApps.map(({ packageName, proposedVersion }) => [packageName, proposedVersion])
);
for (const { packageName, directory, version } of candidate.apps) {
  const manifest = `${directory}/package.json`;
  assert.equal(JSON.parse(git('show', `${sourceSha}:${manifest}`)).name, packageName);
  const versioned = JSON.parse(git('show', `${candidateSha}:${manifest}`));
  assert.equal(versioned.name, packageName);
  assert.equal(versioned.version, version);
  const changelog = git('show', `${candidateSha}:${directory}/CHANGELOG.md`);
  const [, releaseNotes] = changelog.split(/^## /m);
  assert.equal(releaseNotes?.split('\n')[0], version);
  console.log(`${packageName}\n## ${releaseNotes.trimEnd()}`);
}
NODE

git for-each-ref --format='%(objectname) %(refname)' refs/tags > "$handoff_dir/local-tags.after"
git ls-remote --sort=refname --refs origin refs/heads/main 'refs/tags/*' > "$handoff_dir/remote-refs.after"
cmp "$handoff_dir/local-tags.before" "$handoff_dir/local-tags.after"
cmp "$handoff_dir/remote-refs.before" "$handoff_dir/remote-refs.after"
```
