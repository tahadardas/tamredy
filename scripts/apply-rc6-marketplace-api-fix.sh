#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

api=tamreedy-api-1
admin=tamreedy-admin-1
base=tamreedy-api:rc6-e23062fd5bd6
fixed=tamreedy-api:rc6-e23062fd5bd6-marketplace1
settings=/root/tamreedy-rc6-config
override=$settings/api-marketplace.override.yml
lock=/var/www/vhosts/dardus.com.sy/tamredy.dardus.com.sy/tamreedy/.tamreedy-deployment.lock
ip=85.215.243.237

die() { printf '%s\n' "$*" >&2; exit 1; }
image() { docker inspect --format '{{.Config.Image}}' "$1"; }
api_ready() {
  for attempt in {1..15}; do
    if curl --noproxy '*' -fsS --max-time 3 --connect-to "$ip:18300:127.0.0.1:18300" \
      "https://$ip:18300/api/health/ready" >/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}
admin_refresh() {
  docker exec "$admin" nginx -s reload
  for attempt in {1..10}; do
    if docker exec "$admin" wget -qO /dev/null http://127.0.0.1/api/health; then
      return 0
    fi
    sleep 1
  done
  return 1
}

[[ $EUID == 0 ]] || die 'Run from the root SSH session.'
[[ -s $settings/runtime.env ]] || die 'RC6 runtime.env is missing.'
exec 9>"$lock"
flock -n 9 || die 'Another Tamreedy deployment is in progress.'

current=$(image "$api")
[[ $(docker port "$api" 3000/tcp) == '127.0.0.1:18301' ]] || die 'Expected the RC6 HTTPS cutover on port 18300.'
if [[ $current == "$fixed" ]]; then
  api_ready && admin_refresh || die 'The marketplace image is installed but the health checks failed.'
  printf 'RC6 marketplace API update verified on port 18300.\n'
  exit 0
fi
[[ $current == "$base" ]] || die "Unexpected current API image: $current"

config_files=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$api")
IFS=, read -r -a configs <<<"$config_files"
(( ${#configs[@]} > 0 )) || die 'No current API Compose files found.'
args=(-p tamreedy --env-file "$settings/runtime.env")
for file in "${configs[@]}"; do
  [[ $file == /root/tamreedy-releases/* && -f $file ]] || die "Unexpected current Compose file: $file"
  args+=(-f "$file")
done

export TAMREEDY_API_IMAGE="$base" TAMREEDY_WORKER_IMAGE TAMREEDY_ADMIN_IMAGE
TAMREEDY_WORKER_IMAGE=$(image tamreedy-worker-1)
TAMREEDY_ADMIN_IMAGE=$(image "$admin")
docker compose "${args[@]}" config --quiet
curl --noproxy '*' -fsS --max-time 6 --connect-to "$ip:18300:127.0.0.1:18300" \
  "https://$ip:18300/api/health/ready" >/dev/null
docker build --build-arg "API_BASE=$base" -t "$fixed" .
printf 'services:\n  api:\n    image: %s\n' "$fixed" > "$override"

recover() {
  local status=$?
  if (( status != 0 )); then
    printf 'API update verification failed. Restoring the previous API image.\n' >&2
    if ! docker compose "${args[@]}" up -d --no-deps --no-build --pull never api ||
      ! api_ready || ! admin_refresh; then
      printf 'Automatic rollback could not be verified. Inspect tamreedy-api-1.\n' >&2
    fi
  fi
  return "$status"
}
trap recover EXIT
docker compose "${args[@]}" -f "$override" up -d --no-deps --no-build --pull never api
[[ $(image "$api") == "$fixed" ]]
[[ $(docker port "$api" 3000/tcp) == '127.0.0.1:18301' ]]
api_ready
admin_refresh
trap - EXIT
printf 'RC6 marketplace API update verified on port 18300.\n'
