# Verify the local Compose stack

Use Bash from the repository root with `curl`, a reachable Docker engine, Docker Compose and a BuildKit builder that supports Compose `additional_contexts` with a `service:` reference. The builds need access to the base images and the pinned packages. The app Dockerfiles install the manifest-pinned pnpm, run a frozen install and build inside Docker from the workspace root. A fresh checkout with no host dependencies or build output is enough.

## Build and extract the Vite artifact

Choose an unused Compose project name for a clean verification and free loopback ports. Run the blocks in order in the same shell and investigate any unexpected failure before continuing. If you run the blocks as a script, use `bash -e` to stop on failed checks.

```bash
project=goto-local
export DISTRIBUTION_PORT=8080 NUXT_PORT=3000

stack() {
  docker compose -p "$project" -f ci-cd/compose.yaml "$@"
}

docker info >/dev/null
docker compose version
```

Build all four images with `stack build` for everyday use. For a clean verification, run the uncached build from a fresh checkout with the new project name.

```bash
stack build --no-cache
```

Vite's scratch image contains the static files at `/dist`. To extract those files on their own, use the image reference reported by Compose and copy from a container that stays stopped. The trap removes the temporary container even if the copy fails.

```bash
work_dir=$(mktemp -d)
mkdir "$work_dir/dist"
(
  set -e
  artifact_image=$(stack config --images vite-artifact)
  container=$(docker create "$artifact_image" /unused)
  trap 'docker rm "$container" >/dev/null' EXIT
  docker cp "$container:/dist/." "$work_dir/dist"
)
test -s "$work_dir/dist/index.html"
```

Compose also passes the Vite image to the nginx build as a named context. The distribution image copies `/dist` into `/srv/vite` at build time and serves that directory as its static origin. The manual extraction above is for inspection or static delivery elsewhere.

## Start the stack

```bash
stack up -d --no-build
stack ps
```

Expect three running services. Hono runs `node dist/index.js` on port 4000 inside the Compose network. Nuxt runs `node .output/server/index.mjs` with `API_URL=http://api:4000` and production mocks disabled. The Vite artifact service has zero runtime replicas.

| URL with default ports                              | What it serves                                             |
| --------------------------------------------------- | ---------------------------------------------------------- |
| `http://127.0.0.1:8080/palette`                     | Vite SPA via nginx                                         |
| `http://127.0.0.1:8080/api/palettes/aurora`         | Hono via nginx, which preserves the request path and query |
| `http://127.0.0.1:3000/palette-ssr`                 | Nuxt SSR page                                              |
| `http://127.0.0.1:3000/api/palettes/aurora`         | Hono via the Nuxt chooser route                            |
| `http://127.0.0.1:3000/api/palette-ssr?name=aurora` | Nuxt SSR JSON backed by Hono                               |

## Verify delivery and SSR

Define these helpers to check exact responses and give startup and recovery a bounded wait. A timeout or failed assertion returns a nonzero status.

```bash
distribution="http://127.0.0.1:$DISTRIBUTION_PORT"
nuxt="http://127.0.0.1:$NUXT_PORT"
aurora_path=/api/palettes/aurora
ssr_path='/api/palette-ssr?name=aurora'
aurora='["indigo","harbor blue"]'

http_status() {
  curl --silent --max-time 2 --output /dev/null --write-out '%{http_code}' "$1"
}

wait_status() {
  local url=$1 expected=$2 status attempt
  for attempt in {1..20}; do
    if status=$(http_status "$url") && [ "$status" = "$expected" ]; then
      return 0
    fi
    sleep 1
  done
  printf 'Timed out waiting for HTTP %s from %s\n' "$expected" "$url" >&2
  return 1
}

assert_response() {
  local url=$1 expected_status=$2 expected_body=$3 status
  status=$(curl --silent --show-error --max-time 2 --output "$work_dir/response" \
    --write-out '%{http_code}' "$url") || return 1
  if [ "$status" != "$expected_status" ] || [ "$(cat "$work_dir/response")" != "$expected_body" ]; then
    printf 'Expected HTTP %s and %s from %s, got HTTP %s\n' \
      "$expected_status" "$expected_body" "$url" "$status" >&2
    return 1
  fi
}

assert_aurora() {
  assert_response "$distribution$aurora_path" 200 "$aurora"
}
```

Fetch the Vite deep link twice, as on direct entry and reload. Compare both responses with the extracted SPA entry and check that the JavaScript asset matches the extracted file. An unknown asset returns HTTP 404.

```bash
wait_status "$distribution/palette" 200
curl -fsS --max-time 2 "$distribution/palette" -o "$work_dir/deep-link.html"
curl -fsS --max-time 2 "$distribution/palette" -o "$work_dir/reload.html"
cmp "$work_dir/dist/index.html" "$work_dir/deep-link.html"
cmp "$work_dir/deep-link.html" "$work_dir/reload.html"

asset=$(sed -nE 's@.*src="(/assets/[^"]+\.js)".*@\1@p' "$work_dir/deep-link.html")
test -n "$asset"
curl -fsS --max-time 2 "$distribution$asset" -o "$work_dir/asset.js"
cmp "$work_dir/dist$asset" "$work_dir/asset.js"
test "$(http_status "$distribution/assets/missing.js")" = 404
```

Check the API responses and fetch the initial Nuxt HTML using `curl`, which executes no client JavaScript. The HTML list must contain `indigo` followed by `harbor blue`.

```bash
wait_status "$distribution$aurora_path" 200
wait_status "$nuxt$ssr_path" 200
assert_aurora
assert_response "$distribution/api/palettes/unknown" 404 '{"error":"Not found"}'
assert_response "$nuxt$aurora_path" 200 "$aurora"
assert_response "$nuxt/api/palettes/unknown" 404 '{"error":"Not found"}'
assert_response "$nuxt$ssr_path" 200 '{"palette":"aurora","colors":["indigo","harbor blue"]}'

curl -fsS --max-time 2 "$nuxt/palette-ssr" -o "$work_dir/ssr.html"
colors=$(grep -Eo '<li([[:space:]][^>]*)?>(indigo|harbor blue)</li>' "$work_dir/ssr.html" \
  | sed -E 's/<[^>]+>//g')
test "$colors" = $'indigo\nharbor blue'
```

## Stop and recover Hono

With Hono stopped, the upstream routes return HTTP 502 and nginx still serves the SPA. The normal Aurora assertion should report that it got HTTP 502.

```bash
stack stop api
wait_status "$distribution$aurora_path" 502
wait_status "$nuxt$aurora_path" 502
wait_status "$nuxt$ssr_path" 502
test "$(http_status "$distribution/palette")" = 200
if assert_aurora; then
  printf 'Aurora unexpectedly succeeded with Hono stopped\n' >&2
  false
fi
```

Start Hono again and run the same assertion once the routes return HTTP 200.

```bash
stack start api
wait_status "$distribution$aurora_path" 200
wait_status "$nuxt$ssr_path" 200
assert_aurora
assert_response "$nuxt$aurora_path" 200 "$aurora"
assert_response "$nuxt$ssr_path" 200 '{"palette":"aurora","colors":["indigo","harbor blue"]}'
```

## Tear down

Remove the project containers and network with `stack down`. For a disposable verification project, remove its images as well. The final checks confirm there are no project containers and neither loopback port accepts an HTTP request.

```bash
stack down --rmi local
rm -r "$work_dir"
containers=$(stack ps -a -q)
test -z "$containers"
if http_status "$distribution/palette" >/dev/null || http_status "$nuxt/palette-ssr" >/dev/null; then
  printf 'A stack endpoint still accepts HTTP requests\n' >&2
  false
fi
```

## Run published Hono and Nuxt images

Use a distinct Compose project and env file for each disposable target. Run Compose when `jq` prints a Hono or Nuxt image reference from the completed `published-release.json`. Skip this deployment for a no-release result or a Vite-only publication. [Publication output](pipeline-example.md)

```bash
jq -r '
  select(.status == "completed") | .images[]
  | select(.directory == "apps/api" or .directory == "apps/nuxt")
  | [.directory, (.repository + "@" + .digest)] | @tsv
' published-release.json
```

Keep the target's current references for `apps/api` and `apps/nuxt` in its env file, for example `/tmp/goto-dev.env`. Pick a free loopback port for that target.

```dotenv
API_IMAGE=registry.example/team/goto/api@sha256:1111111111111111111111111111111111111111111111111111111111111111
NUXT_IMAGE=registry.example/team/goto/nuxt-app@sha256:2222222222222222222222222222222222222222222222222222222222222222
NUXT_PORT=39101
```

Use this wrapper for the target. Compose gives shell variables priority over the env file, so the wrapper clears the three deployment inputs for each invocation.

```bash
published_stack() {
  env -u API_IMAGE -u NUXT_IMAGE -u NUXT_PORT \
    docker compose -p goto-dev --env-file /tmp/goto-dev.env -f ci-cd/compose.deploy.yaml "$@"
}

published_stack up -d
published_stack ps
curl -fsS --retry 10 --retry-all-errors --retry-max-time 20 --max-time 2 \
  http://127.0.0.1:39101/api/palettes/aurora
curl -fsS http://127.0.0.1:39101/palette-ssr
```

For a Nuxt-only release, update only `NUXT_IMAGE` in the same env file and select `nuxt`. Nuxt reaches the existing Hono service at `http://api:4000`.

```bash
published_stack up -d --no-deps nuxt
```

For an API-only release, update only `API_IMAGE` and select `api`.

```bash
published_stack up -d --no-deps api
```

Run `published_stack config` to preview both references and the published Nuxt port before starting the target. For a single-service release, run `published_stack config nuxt` or `published_stack config api` for the selected service. Use the rendered Nuxt host port in the HTTP probes if you change it from 39101.

To check a service's running image, use `docker inspect --format '{{.State.Running}} {{.Config.Image}} {{.Image}}' <container>` and compare the reference and image ID with the release and `docker image inspect --format '{{.Id}}' <repository@digest>`. Use `published_stack down` to tear down the disposable target.
