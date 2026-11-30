#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

settings=/root/tamreedy-rc6-config
override=$settings/visit-location.override.yml
root=/var/www/vhosts/dardus.com.sy/tamredy.dardus.com.sy/tamreedy
api_base=tamreedy-api:rc6-patient-support1
worker_base=tamreedy-worker:rc6-e23062fd5bd6
api_new=tamreedy-api:rc6-visit-location1
worker_new=tamreedy-worker:rc6-visit-location1
ip=85.215.243.237

die() { printf '%s\n' "$*" >&2; exit 1; }
image() { docker inspect --format '{{.Config.Image}}' "$1"; }
psql_read() { docker exec tamreedy-db-1 psql -X -qAt -v ON_ERROR_STOP=1 -U tamreedy -d tamreedy -c "$1"; }
ready() {
  for attempt in {1..20}; do
    if curl --noproxy '*' -fsS --max-time 4 --connect-to "$ip:18300:127.0.0.1:18300" \
      "https://$ip:18300/api/health/ready" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}
verify_admin() {
  docker exec tamreedy-admin-1 nginx -s reload
  for attempt in {1..10}; do
    if docker exec tamreedy-admin-1 wget -qO /dev/null http://127.0.0.1/api/health; then return 0; fi
    sleep 1
  done
  return 1
}

[[ $EUID == 0 && -s $settings/runtime.env ]] || die 'Run as root on the configured RC6 server.'
exec 9>"$root/.tamreedy-deployment.lock"
flock -n 9 || die 'Another Tamreedy deployment is in progress.'
[[ $(docker port tamreedy-api-1 3000/tcp) == '127.0.0.1:18301' ]] || die 'Expected the HTTPS cutover on 18300.'
current_api=$(image tamreedy-api-1)
current_worker=$(image tamreedy-worker-1)
if [[ $current_api == "$api_new" && $current_worker == "$worker_new" ]]; then
  ready && verify_admin || die 'Installed location patch has failed its health checks.'
  echo 'Verified visit location policy on API 18300 and Admin 18380.'
  exit 0
fi
[[ $current_api == "$api_base" && $current_worker == "$worker_base" ]] || die 'The installed API/worker differ from the tested baseline.'

list=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' tamreedy-api-1)
IFS=, read -r -a files <<<"$list"
(( ${#files[@]} > 0 )) || die 'No running API Compose configuration found.'
args=(-p tamreedy --env-file "$settings/runtime.env")
for file in "${files[@]}"; do
  [[ -f $file && ( $file == /root/tamreedy-releases/* || $file == "$settings/api-marketplace.override.yml" ||
    $file == "$settings/patient-support.override.yml" ) ]] || die "Unexpected Compose file: $file"
  args+=(-f "$file")
done
export TAMREEDY_API_IMAGE="$api_base" TAMREEDY_WORKER_IMAGE="$worker_base" TAMREEDY_ADMIN_IMAGE
TAMREEDY_ADMIN_IMAGE=$(image tamreedy-admin-1)
docker compose "${args[@]}" config --quiet
ready

docker build --build-arg "BASE_IMAGE=$api_base" -t "$api_new" api
docker build --build-arg "BASE_IMAGE=$worker_base" -t "$worker_new" worker
printf 'services:\n  api:\n    image: %s\n    environment:\n      REQUIRE_CONFIRMED_VISIT_LOCATION: "true"\n  worker:\n    image: %s\n  migrate:\n    image: %s\n' "$api_new" "$worker_new" "$api_new" > "$override"
next=("${args[@]}" -f "$override")
docker compose "${next[@]}" config --quiet

install -d -m 700 /root/tamreedy-backups
backup=$(mktemp -d /root/tamreedy-backups/visit-location.XXXXXX)
docker exec tamreedy-db-1 pg_dump -U tamreedy -Fc tamreedy > "$backup/database.dump"
docker exec -i tamreedy-db-1 pg_restore --list < "$backup/database.dump" >/dev/null
printf 'Backup saved in %s\n' "$backup"
docker compose "${next[@]}" run --rm --no-deps --pull never migrate

active=$(psql_read "SELECT count(*) FROM care_requests WHERE status IN ('ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE','ESCALATED')")
[[ $active == 0 ]] || die "There are $active active visits. Retry after they finish."

recover() {
  local status=$?
  if (( status != 0 )); then
    echo 'Health verification failed. Restoring previous API and worker images.' >&2
    if ! docker compose "${args[@]}" up -d --no-deps --no-build --pull never api worker || ! ready || ! verify_admin; then
      echo 'Automatic image rollback could not be verified.' >&2
    fi
  fi
  return "$status"
}
trap recover EXIT
docker compose "${next[@]}" up -d --no-deps --no-build --pull never api worker
[[ $(image tamreedy-api-1) == "$api_new" && $(image tamreedy-worker-1) == "$worker_new" ]]
docker exec tamreedy-api-1 node -e 'process.exit(process.env.REQUIRE_CONFIRMED_VISIT_LOCATION === "true" ? 0 : 1)'
ready
verify_admin
[[ $(psql_read "SELECT count(*) FROM schema_migrations WHERE name='106_confirmed_visit_location.sql'") == 1 ]]
trap - EXIT
echo 'Verified visit location policy on API 18300 and Admin 18380.'
