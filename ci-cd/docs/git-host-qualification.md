# Qualify a Git host for release publication

Run this check before enabling publication on a Git host. Choose the Git host independently of the CI runner. Use an authorized disposable repository on the intended server, or an isolated disposable ref namespace with equivalent protection on every tested ref. Use the intended transport and the same scoped identity and permissions as the release job. Apply the intended branch and tag rules, including any release identity exemptions. Arrange for an authorized administrator to configure the probe's temporary denial rule and clean up the disposable repository or refs. Keep other writers off the probe branch, tags and optional sentinel during the check. [Runner setup](pipeline-example.md#runner-setup-and-retries) · [Publisher](../release/publication.ts)

Seed the branch with one commit before running the check. Leave all probe version tags absent. A disposable repository lets you use the same branch and tag names that the production rules match. Set `target` to its single resolved push destination, without credentials in the URL. Use the intended credential helper or SSH configuration. Set `object_format` to the repository's Git object format (`sha1` or `sha256`). Set `branch_ref` to the full branch ref (for example, `refs/heads/main`), `tag_prefix` to the prefix under `refs/tags/` (normally `@goto`), and `version` to an unused version (for example, `0.0.1`). You can set `sentinel_ref` to another seeded direct ref you control to check that it stays at its original object ID. To qualify a separate hotfix rule set, use the representative maintenance branch, a hotfix version and edit `apps` to contain only its app.

Run the following in Bash in a clean shell with the release transport configuration and no Git repository environment overrides. It creates a disposable client and saves evidence under its temporary directory. The example uses a single-parent candidate, the default release identity and direct annotated tags with fixture image digests. Use the selected release configuration’s name and email in the probe when you override the defaults. If the host inspects commit content, messages, tag annotations or checks, use representative objects and satisfy the usual release requirements for that candidate before either push. Use the same objects in both attempts. [Git metadata identity](release-planner.md#release-configuration)

```bash
set -euo pipefail
apps=(api nuxt-app vite-app)
work=$(mktemp -d)
mkdir "$work/evidence"
evidence="$work/evidence"
printf 'Evidence directory %s\n' "$evidence"
git init --template= --initial-branch=main --object-format="$object_format" "$work/client"
cd "$work/client"

git remote add qualification "$target"
git config remote.qualification.pushurl "$target"
# Apply any required remote-specific transport settings to qualification here.
test "$(git remote get-url --all qualification)" = "$target"
test "$(git remote get-url --push --all qualification)" = "$target"

tag_refs=()
for app in "${apps[@]}"; do
  tag_refs+=("refs/tags/$tag_prefix/$app-$version")
done
watched_refs=("$branch_ref" "${tag_refs[@]}")
if [[ -n ${sentinel_ref:-} ]]; then
  git check-ref-format "$sentinel_ref"
  watched_refs+=("$sentinel_ref")
fi

snapshot() {
  git -c protocol.version=2 ls-remote --symref --refs -- qualification "${watched_refs[@]}" |
    awk -v refs="${watched_refs[*]}" '
      BEGIN { split(refs, names); for (i in names) watched[names[i]] = 1 }
      $NF in watched
    ' | LC_ALL=C sort
}

snapshot > "$evidence/baseline.refs"
source_sha=$(awk -v ref="$branch_ref" '$NF == ref { print $1 }' "$evidence/baseline.refs")
oid_pattern='^([0-9a-f]{40}|[0-9a-f]{64})$'
[[ $branch_ref == refs/heads/* && $source_sha =~ $oid_pattern ]]
if [[ -n ${sentinel_ref:-} ]]; then
  sentinel_sha=$(awk -v ref="$sentinel_ref" '$NF == ref { print $1 }' "$evidence/baseline.refs")
  [[ $sentinel_ref != "$branch_ref" && $sentinel_sha =~ $oid_pattern ]]
fi
git fetch --no-tags --refmap= -- qualification "$branch_ref"
test "$(git rev-parse FETCH_HEAD)" = "$source_sha"

git config user.name 'Goto Release'
git config user.email 'release@goto-vue.invalid'
candidate_sha=$(git commit-tree --no-gpg-sign "${source_sha}^{tree}" -p "$source_sha" -m 'chore: probe release')
leases=("--force-with-lease=$branch_ref:$source_sha")
refspecs=("$candidate_sha:$branch_ref")
printf '%s\t%s\n' "$candidate_sha" "$branch_ref" > "$evidence/updates.refs"
for i in "${!tag_refs[@]}"; do
  ref="${tag_refs[i]}"
  tag="${ref#refs/tags/}"
  app="${apps[i]}"
  test -z "$(awk -v ref="$ref" '$NF == ref { print $1 }' "$evidence/baseline.refs")"
  git tag --annotate --no-sign -m "Image: registry.example.com/team/$app@sha256:$(printf '%064d' 1)" "$tag" "$candidate_sha"
  tag_sha=$(git rev-parse --verify "${ref}^{tag}")
  test "$(git rev-parse "${ref}^{commit}")" = "$candidate_sha"
  leases+=("--force-with-lease=$ref:")
  refspecs+=("$tag_sha:$ref")
  printf '%s\t%s\n' "$tag_sha" "$ref" >> "$evidence/updates.refs"
done
{
  awk -v ref="$branch_ref" '$NF != ref' "$evidence/baseline.refs"
  cat "$evidence/updates.refs"
} | LC_ALL=C sort > "$evidence/expected.refs"

probe() {
  local outcome=$1 status=0
  local attempt="$evidence/$outcome"
  mkdir "$attempt"
  snapshot > "$attempt/before.refs"
  diff -u "$evidence/baseline.refs" "$attempt/before.refs"

  git -c remote.qualification.mirror=false -c push.pushOption= push \
    --porcelain --no-verify --atomic --no-follow-tags --recurse-submodules=no --no-signed \
    "${leases[@]}" -- qualification "${refspecs[@]}" > "$attempt/push.log" 2>&1 || status=$?
  printf '%s\n' "$status" > "$attempt/status"
  snapshot > "$attempt/after.refs"
  cat "$attempt/push.log"

  if [[ $outcome == accepted ]]; then
    diff -u "$evidence/expected.refs" "$attempt/after.refs"
    test "$status" -eq 0
  else
    diff -u "$attempt/before.refs" "$attempt/after.refs"
    test "$status" -ne 0
  fi
}
```

1. Configure a server-side rule that rejects creation of exactly one planned tag for the probe identity while leaving the branch and remaining tags eligible. Run `probe rejected`. Confirm that the receiver processed the batch and denied the designated tag under that rule. Git may report this status as `[remote rejected]`. A local error, stale lease, existing tag, transport failure or general write denial gives no evidence of rollback. The saved snapshots for the batch and any sentinel must be identical.
2. Remove only the temporary denial and run `probe accepted`. The same branch and tag batch must succeed. The readback must match the candidate commit ID and all annotated tag object IDs and preserve the optional sentinel. The probe disables client hooks and sends explicit refspecs to measure the server's behavior.
3. Record the date, host and version or managed service, repository or namespace, transport and push destination, Git client version, release identity's granted scope, and applicable branch and tag rules. Include the temporary denial and the evidence that the receiver applied it. Retain the push statuses and before/after ref IDs for each attempt with secrets removed from the logs. Require both checks to pass under the intended configuration before enabling publication.

## Rehearse on a disposable local receiver

Initialize a bare repository and an unrelated ref as a control. This creates a local-only receiver with a per-ref `update` hook. Its exit status rejects just the Nuxt tag.

```bash
local_root=$(mktemp -d)
target="$local_root/receiver.git"
object_format=${object_format:-sha1}
branch_ref=refs/heads/main
sentinel_ref=refs/heads/unrelated
tag_prefix=@goto
version=0.0.1
git init --bare --template= --initial-branch=main --object-format="$object_format" "$target"
tree=$(git -C "$target" mktree </dev/null)
seed=$(git -C "$target" -c user.name='Release Probe' -c user.email=probe@example.invalid \
  commit-tree --no-gpg-sign "$tree" -m 'Seed the release probe')
git -C "$target" update-ref "$branch_ref" "$seed"
git -C "$target" update-ref "$sentinel_ref" "$seed"
mkdir "$target/hooks"
cat > "$target/hooks/update" <<'HOOK'
#!/bin/sh
if [ "$1" = refs/tags/@goto/nuxt-app-0.0.1 ]; then
  printf 'Release probe receiver rejects %s\n' "$1" >&2
  exit 1
fi
HOOK
chmod +x "$target/hooks/update"
git -C "$target" config core.hooksPath "$target/hooks"
git -C "$target" config receive.advertiseAtomic true
```

Run the probe setup above in the same shell, then run the checks below. The unsupported attempt must report that the receiver does not support atomic push and leave every ref unchanged.

```bash
probe rejected
grep -F 'Release probe receiver rejects refs/tags/@goto/nuxt-app-0.0.1' "$evidence/rejected/push.log"

mv "$target/hooks/update" "$target/hooks/update.disabled"
git -C "$target" config receive.advertiseAtomic false
probe unsupported
grep -F 'does not support --atomic push' "$evidence/unsupported/push.log"

git -C "$target" config receive.advertiseAtomic true
probe accepted
```

Retain the evidence directory and remove the disposable client and receiver when no longer needed. The local result exercises a Git receiver. Record host qualification only after running both checks on the intended host with the intended rules and release identity.
