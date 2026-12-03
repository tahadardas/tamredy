#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

settings=/root/tamreedy-rc6-config
root=/var/www/vhosts/dardus.com.sy/tamredy.dardus.com.sy/tamreedy
override=$settings/nurse-license.override.yml
api_base=tamreedy-api:rc6-visit-location1
admin_base=tamreedy-admin:rc6-patient-support1
api_new=tamreedy-api:rc6-nurse-license1
admin_new=tamreedy-admin:rc6-nurse-license1
ip=85.215.243.237
asset=$(<admin-asset.txt)

die() { printf '%s\n' "$*" >&2; exit 1; }
image() { docker inspect --format '{{.Config.Image}}' "$1"; }
ready() {
  for attempt in {1..20}; do
    if curl --noproxy '*' -fsS --max-time 4 --connect-to "$ip:18300:127.0.0.1:18300" \
      "https://$ip:18300/api/health/ready" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  return 1
}
admin_ready() {
  for attempt in {1..12}; do
    if curl --noproxy '*' -fsS --max-time 4 http://127.0.0.1:18380/api/health >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}
verify() {
  [[ $(image tamreedy-api-1) == "$api_new" && $(image tamreedy-admin-1) == "$admin_new" ]] &&
    docker exec tamreedy-api-1 node -e 'process.exit(process.env.REQUIRE_CONFIRMED_VISIT_LOCATION === "true" ? 0 : 1)' &&
    ready && admin_ready && docker exec tamreedy-admin-1 wget -qO /dev/null "http://127.0.0.1/assets/$asset"
}

[[ $EUID == 0 && -s $settings/runtime.env ]] || die 'Run as root on the configured RC6 server.'
exec 9>"$root/.tamreedy-deployment.lock"
flock -n 9 || die 'Another Tamreedy deployment is in progress.'
[[ $(docker port tamreedy-api-1 3000/tcp) == '127.0.0.1:18301' ]] || die 'Expected the HTTPS configuration on port 18300.'
admin_ports=$(docker port tamreedy-admin-1 80/tcp)
grep -Eq ':18380$' <<<"$admin_ports" || die 'Expected the admin service on port 18380.'
api_current=$(image tamreedy-api-1)
admin_current=$(image tamreedy-admin-1)
if [[ $api_current == "$api_new" && $admin_current == "$admin_new" ]]; then
  verify || die 'The installed update failed verification.'
  echo 'Nurse license update verified.'
  exit 0
fi
[[ $api_current == "$api_base" && $admin_current == "$admin_base" ]] || die 'The installed API and Admin images differ from the expected baseline.'

list=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' tamreedy-api-1)
IFS=, read -r -a files <<<"$list"
args=(-p tamreedy --env-file "$settings/runtime.env")
location_config=false
for file in "${files[@]}"; do
  [[ -f $file && ( $file == /root/tamreedy-releases/* || $file == "$settings/api-marketplace.override.yml" ||
    $file == "$settings/patient-support.override.yml" || $file == "$settings/visit-location.override.yml" ) ]] ||
    die "Unexpected Compose file: $file"
  if [[ $file == "$settings/visit-location.override.yml" ]]; then location_config=true; fi
  args+=(-f "$file")
done
[[ $location_config == true ]] || die 'Visit location configuration was not found.'
export TAMREEDY_API_IMAGE="$api_base" TAMREEDY_ADMIN_IMAGE="$admin_base" TAMREEDY_WORKER_IMAGE
TAMREEDY_WORKER_IMAGE=$(image tamreedy-worker-1)
docker compose "${args[@]}" config --quiet
ready && admin_ready || die 'The current stack failed health verification.'

docker build --build-arg "BASE_IMAGE=$api_base" -t "$api_new" api
docker build --build-arg "BASE_IMAGE=$admin_base" -t "$admin_new" admin
printf 'services:\n  api:\n    image: %s\n  admin:\n    image: %s\n' "$api_new" "$admin_new" > "$override"
next=("${args[@]}" -f "$override")
docker compose "${next[@]}" config --quiet

active=$(docker exec tamreedy-db-1 psql -X -qAt -v ON_ERROR_STOP=1 -U tamreedy -d tamreedy \
  -c "SELECT count(*) FROM care_requests WHERE status IN ('ASSIGNED','EN_ROUTE','ARRIVED','IN_SERVICE','ESCALATED')")
[[ $active == 0 ]] || die "There are $active active visits. Retry when they have ended."

recover() {
  local status=$?
  if (( status != 0 )); then
    echo 'Health verification failed. Restoring previous API and Admin images.' >&2
    if ! docker compose "${args[@]}" up -d --no-deps --no-build --pull never api ||
      ! ready || ! docker compose "${args[@]}" up -d --no-deps --no-build --pull never --force-recreate admin ||
      ! admin_ready; then
      echo 'Automatic image rollback could not be verified.' >&2
    fi
  fi
  return "$status"
}
trap recover EXIT
docker compose "${next[@]}" up -d --no-deps --no-build --pull never api
ready
docker compose "${next[@]}" up -d --no-deps --no-build --pull never admin
[[ $(docker port tamreedy-admin-1 80/tcp | sort) == "$(sort <<<"$admin_ports")" ]]
verify
trap - EXIT
echo 'Nurse license update verified on API 18300 and Admin 18380.'
