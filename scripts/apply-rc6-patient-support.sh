#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

settings=/root/tamreedy-rc6-config
override=$settings/patient-support.override.yml
rollback=$settings/patient-support.rollback.yml
root=/var/www/vhosts/dardus.com.sy/tamredy.dardus.com.sy/tamreedy
api_fixed=tamreedy-api:rc6-patient-support1
admin_fixed=tamreedy-admin:rc6-patient-support1
ip=85.215.243.237
asset=$(<admin-asset.txt)

die() { printf '%s\n' "$*" >&2; exit 1; }
image() { docker inspect --format '{{.Config.Image}}' "$1"; }
ready() {
  for attempt in {1..20}; do
    if curl --noproxy '*' -fsS --max-time 4 --connect-to "$ip:18300:127.0.0.1:18300" \
      "https://$ip:18300/api/health/ready" >/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}
admin_ready() {
  for attempt in {1..12}; do
    if docker exec tamreedy-admin-1 wget -qO /dev/null http://127.0.0.1/api/health; then return 0; fi
    sleep 1
  done
  return 1
}
verify() {
  [[ $(image tamreedy-api-1) == "$api_fixed" && $(image tamreedy-admin-1) == "$admin_fixed" ]] &&
    ready && admin_ready && docker exec tamreedy-admin-1 wget -qO /dev/null "http://127.0.0.1/assets/$asset"
}

[[ $EUID == 0 && -s $settings/runtime.env ]] || die 'Run as root on the configured RC6 server.'
exec 9>"$root/.tamreedy-deployment.lock"
flock -n 9 || die 'Another Tamreedy deployment is in progress.'
[[ $(docker port tamreedy-api-1 3000/tcp) == '127.0.0.1:18301' ]] || die 'Expected the HTTPS configuration on port 18300.'
admin_ports=$(docker port tamreedy-admin-1 80/tcp)
grep -Eq ':18380$' <<<"$admin_ports" || die 'Expected the admin service on port 18380.'
api_old=$(image tamreedy-api-1)
admin_old=$(image tamreedy-admin-1)
if [[ $api_old == "$api_fixed" && $admin_old == "$admin_fixed" ]]; then
  verify || die 'Installed update failed its health checks.'
  echo 'Patient support and patient record update verified.'
  exit 0
fi
[[ $api_old =~ ^tamreedy-api:rc6-e23062fd5bd6(-marketplace1)?$ ]] || die "Unexpected API image: $api_old"
[[ $admin_old =~ ^tamreedy-admin:rc6-e23062fd5bd6(-http1|-settlements1|-legacyreview1)?$ ]] || die "Unexpected Admin image: $admin_old"

list=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' tamreedy-api-1)
IFS=, read -r -a files <<<"$list"
(( ${#files[@]} > 0 )) || die 'No running API Compose configuration found.'
args=(-p tamreedy --env-file "$settings/runtime.env")
for file in "${files[@]}"; do
  [[ -f $file && ( $file == /root/tamreedy-releases/* || $file == "$settings/api-marketplace.override.yml" || $file == "$rollback" ) ]] || die "Unexpected Compose file: $file"
  args+=(-f "$file")
done
export TAMREEDY_API_IMAGE="$api_old" TAMREEDY_ADMIN_IMAGE="$admin_old" TAMREEDY_WORKER_IMAGE
TAMREEDY_WORKER_IMAGE=$(image tamreedy-worker-1)
docker compose "${args[@]}" config --quiet
ready

docker build --build-arg "BASE_IMAGE=$api_old" -t "$api_fixed" api
docker build --build-arg "BASE_IMAGE=$admin_old" -t "$admin_fixed" admin
printf 'services:\n  api:\n    image: %s\n  admin:\n    image: %s\n  migrate:\n    image: %s\n' "$api_fixed" "$admin_fixed" "$api_fixed" > "$override"
next=("${args[@]}" -f "$override")
docker compose "${next[@]}" config --quiet

install -d -m 700 /root/tamreedy-backups
backup=$(mktemp -d /root/tamreedy-backups/patient-support.XXXXXX)
docker exec tamreedy-db-1 pg_dump -U tamreedy -Fc tamreedy > "$backup/database.dump"
docker exec -i tamreedy-db-1 pg_restore --list < "$backup/database.dump" >/dev/null
printf 'Backup saved to %s\n' "$backup"
printf 'services:\n  api:\n    image: %s\n  admin:\n    image: %s\n' "$api_old" "$admin_old" > "$rollback"
install -m 600 "$rollback" "$backup/rollback.override.yml"
docker compose "${next[@]}" run --rm --no-deps --pull never migrate

recover() {
  local status=$?
  if (( status != 0 )); then
    echo 'Health verification failed. Restoring previous API and Admin images.' >&2
    if ! docker compose "${args[@]}" -f "$rollback" up -d --no-deps --no-build --pull never api ||
      ! ready || ! docker compose "${args[@]}" -f "$rollback" up -d --no-deps --no-build --pull never admin || ! admin_ready; then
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
echo 'Patient support and patient record update verified.'
