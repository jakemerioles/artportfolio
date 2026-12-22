#!/bin/sh
# Run on the NAS once a minute by nas-watch.sh. Pulls the newest
# published site and dashboard images and restarts whichever changed.
#
# Only the images are updated automatically. compose.nas.yml and .env change only
# when someone runs ./deploy.sh, so a push to the repo cannot alter how the
# container is run on the NAS.
set -eu
PATH=$PATH:/usr/local/bin
cd "$(dirname "$0")"

# one run at a time
n=0
until mkdir .update.lock 2>/dev/null; do
  # a lock older than 15 minutes was left behind by a run that died
  [ -n "$(find .update.lock -maxdepth 0 -mmin +15 2>/dev/null)" ] && { rmdir .update.lock; continue; }
  # the routine check just skips; ./deploy.sh (--all) waits its turn
  [ "${1:-}" = "--all" ] && [ $n -lt 120 ] || exit 0
  n=$((n+1)); sleep 1
done
trap 'rmdir .update.lock' EXIT

compose() { docker compose -f compose.nas.yml --env-file .env "$@"; }
running() { docker inspect -f '{{.Image}}' artportfolio-web-1 artportfolio-admin-1 2>/dev/null || true; }
revision() { docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' artportfolio-web-1 2>/dev/null || true; }

before=$(running)
compose pull -q web admin
if [ "${1:-}" = "--all" ]; then
  compose pull -q cloudflared
  compose up -d --remove-orphans
else
  compose up -d web admin
fi

[ "$(running)" = "$before" ] && exit 0

i=0
until compose exec -T web wget -qO /dev/null http://127.0.0.1:8080/; do
  i=$((i+1))
  [ $i -lt 20 ] || { echo "$(date '+%F %T') new image did not come up" | tee -a update.log; exit 1; }
  sleep 1
done
docker image prune -f --filter label=site=artportfolio >/dev/null
echo "$(date '+%F %T') now running $(revision)" | tee -a update.log
