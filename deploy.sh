#!/bin/sh
# Set up or reconfigure the NAS:   ./deploy.sh
#
# Day to day you do not need this: pushing to main publishes a new image and the
# NAS picks it up by itself. Run this only after changing compose.nas.yml or
# nas-update.sh, or to update the Cloudflare tunnel container.
# The NAS needs the tunnel token in $REMOTE_DIR/.env (TUNNEL_TOKEN=...).
set -eu

HOST="${DEPLOY_HOST:-nas}"
REMOTE_DIR="${DEPLOY_DIR:-/volume1/docker/artportfolio}"

cd "$(dirname "$0")"

echo "==> Copying compose.nas.yml and nas-update.sh to $HOST:$REMOTE_DIR"
COPYFILE_DISABLE=1 tar -cf - compose.nas.yml nas-update.sh |
  ssh "$HOST" "set -e
    mkdir -p '$REMOTE_DIR'
    tar -xf - -C '$REMOTE_DIR'
    chmod 700 '$REMOTE_DIR/nas-update.sh'
    [ -s '$REMOTE_DIR/.env' ] || { echo 'Missing $REMOTE_DIR/.env with TUNNEL_TOKEN'; exit 1; }
    chmod 600 '$REMOTE_DIR/.env'"

echo "==> Pulling images and starting"
ssh "$HOST" "set -e
  PATH=\$PATH:/usr/local/bin
  cd '$REMOTE_DIR'
  ./nas-update.sh --all
  sleep 8
  docker compose -f compose.nas.yml logs --tail 200 cloudflared | grep -q 'Registered tunnel connection' ||
    { echo 'Tunnel is NOT connected (check the token):'; docker compose -f compose.nas.yml logs --tail 15 cloudflared; exit 1; }
  echo 'Tunnel connected.'
  docker compose -f compose.nas.yml ps"
echo "==> Done"
