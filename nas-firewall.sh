#!/bin/sh
# Run on the NAS as root. Walls this site's containers off from the NAS itself
# and from the home network, so that code running in a container can only talk
# to the other containers of this stack and (dashboard and tunnel) the internet.
#
#   sudo ./nas-firewall.sh          apply (safe to run again and again)
#   sudo ./nas-firewall.sh --off    remove
#
# The rules touch only traffic that comes from this stack's two networks, whose
# addresses are pinned in compose.nas.yml. They are lost on reboot, so DSM Task
# Scheduler should run this file as root every few minutes.
set -eu
PATH=/sbin:/usr/sbin:/bin:/usr/bin:$PATH

NETS=172.30.50.0/23          # inside 172.30.50.0/24 + outside 172.30.51.0/24
PRIVATE="10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10"

[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }

# containers' traffic to other machines passes Docker's DOCKER-USER chain when it exists
if iptables -S DOCKER-USER >/dev/null 2>&1; then FWD=DOCKER-USER; else FWD=FORWARD; fi

unhook() {
  while iptables -D INPUT -s $NETS -j ARTSITE-HOST 2>/dev/null; do :; done
  for chain in DOCKER-USER FORWARD; do
    while iptables -D $chain -s $NETS -j ARTSITE-LAN 2>/dev/null; do :; done
  done
}

if [ "${1:-}" = "--off" ]; then
  unhook
  for chain in ARTSITE-HOST ARTSITE-LAN; do
    iptables -F $chain 2>/dev/null || true
    iptables -X $chain 2>/dev/null || true
  done
  echo "removed"
  exit 0
fi

# nothing to do if both hooks are already first in line
if [ "${1:-}" != "--force" ] &&
   iptables -S INPUT 2>/dev/null | sed -n 2p | grep -q -- "-j ARTSITE-HOST" &&
   iptables -S $FWD 2>/dev/null | sed -n 2p | grep -q -- "-j ARTSITE-LAN"; then
  exit 0
fi

# to the NAS itself (DSM, SSH, file sharing, other containers' published ports): refuse
iptables -N ARTSITE-HOST 2>/dev/null || iptables -F ARTSITE-HOST
iptables -A ARTSITE-HOST -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -A ARTSITE-HOST -j DROP

# to the home network, other Docker networks and Tailscale: refuse; within the stack: allow
iptables -N ARTSITE-LAN 2>/dev/null || iptables -F ARTSITE-LAN
iptables -A ARTSITE-LAN -d $NETS -j RETURN
iptables -A ARTSITE-LAN -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
for range in $PRIVATE; do
  iptables -A ARTSITE-LAN -d $range -j DROP
done

unhook
iptables -I INPUT 1 -s $NETS -j ARTSITE-HOST
iptables -I $FWD 1 -s $NETS -j ARTSITE-LAN
echo "applied (forward rules in $FWD)"
