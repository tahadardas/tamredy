#!/usr/bin/env bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

settings=/root/tamreedy-rc6-config
root=/var/www/vhosts/dardus.com.sy/tamredy.dardus.com.sy/tamreedy
override=$settings/patient-notifications.override.yml
base=tamreedy-worker:rc6-visit-location1
updated=tamreedy-worker:rc6-patient-notifications1
ip=85.215.243.237

die() { printf '%s\n' "$*" >&2; exit 1; }
image() { docker inspect --format '{{.Config.Image}}' "$1"; }
verify_worker() {
  local expected=$1
  for attempt in {1..20}; do
    if [[ $(docker inspect --format '{{.State.Running}} {{.Config.Image}}' tamreedy-worker-1) == "true $expected" ]] &&
      docker logs --tail 150 tamreedy-worker-1 2>&1 | grep -F '"event":"worker.started"' | grep -F '"pushConfigured":true' >/dev/null &&
      curl --noproxy '*' -fsS --max-time 4 --connect-to "$ip:18300:127.0.0.1:18300" \
        "https://$ip:18300/api/health/ready" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  return 1
}

[[ $EUID == 0 && -s $settings/runtime.env ]] || die 'Run as root on the configured RC6 server.'
exec 9>"$root/.tamreedy-deployment.lock"
flock -n 9 || die 'Another Tamreedy deployment is in progress.'
current=$(image tamreedy-worker-1)
if [[ $current == "$updated" ]]; then
  verify_worker "$updated" || die 'The installed worker failed verification.'
  echo 'Patient notification worker verified.'
  exit 0
fi
[[ $current == "$base" ]] || die 'Unexpected worker baseline.'

list=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' tamreedy-worker-1)
IFS=, read -r -a files <<<"$list"
(( ${#files[@]} > 0 )) || die 'No running worker Compose configuration found.'
args=(-p tamreedy --env-file "$settings/runtime.env")
for file in "${files[@]}"; do
  [[ -f $file && ( $file == /root/tamreedy-releases/* || $file == "$settings/api-marketplace.override.yml" ||
    $file == "$settings/patient-support.override.yml" || $file == "$settings/visit-location.override.yml" ||
    $file == "$settings/nurse-license.override.yml" ) ]] || die "Unexpected Compose file: $file"
  args+=(-f "$file")
done
export TAMREEDY_WORKER_IMAGE="$base" TAMREEDY_API_IMAGE TAMREEDY_ADMIN_IMAGE
TAMREEDY_API_IMAGE=$(image tamreedy-api-1)
TAMREEDY_ADMIN_IMAGE=$(image tamreedy-admin-1)
docker compose "${args[@]}" config --quiet
curl --noproxy '*' -fsS --max-time 4 --connect-to "$ip:18300:127.0.0.1:18300" \
  "https://$ip:18300/api/health/ready" >/dev/null || die 'The current stack failed health verification.'

docker build --build-arg "BASE_IMAGE=$base" -t "$updated" worker
printf 'services:\n  worker:\n    image: %s\n' "$updated" > "$override"
next=("${args[@]}" -f "$override")
docker compose "${next[@]}" config --quiet

recover() {
  local status=$?
  if (( status != 0 )); then
    echo 'Verification failed. Restoring the previous worker image.' >&2
    if ! docker compose "${args[@]}" up -d --no-deps --no-build --pull never worker ||
      ! verify_worker "$base"; then
      echo 'Automatic worker rollback could not be verified.' >&2
    fi
  fi
  return "$status"
}
trap recover EXIT
docker compose "${next[@]}" up -d --no-deps --no-build --pull never worker
verify_worker "$updated"
trap - EXIT
echo 'Patient notification worker verified.'
