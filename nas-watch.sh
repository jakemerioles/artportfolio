#!/bin/sh
# Runs on the NAS for as long as it is up: checks for newly published images
# once a minute. ./deploy.sh starts it; a DSM Task Scheduler "Boot-up" task
# running this file as the NAS user starts it again after a restart.
cd "$(dirname "$0")"
if [ -f watch.pid ] && kill -0 "$(cat watch.pid)" 2>/dev/null; then
  exit 0   # already running
fi
echo $$ > watch.pid
while :; do
  ./nas-update.sh >/dev/null 2>>watch.err
  sleep 60
done
