#!/bin/bash
# Runs LiveKit and coturn side by side, for a host that lets in no UDP (Railway).
#
#   browser -- wss ------> Railway's HTTPS domain ---> LiveKit, signalling on $PORT
#   browser -- TURN/TCP -> Railway's TCP proxy ------> coturn on 3478 -- UDP, inside --> LiveKit
#
# Browsers must be told to use the relay only (LIVEKIT_RELAY_ONLY=true on the web service): the one
# address LiveKit gives them works nowhere but through coturn.
# If either program stops, the container stops, and the platform starts it again.
set -euo pipefail

fail() {
  echo "start.sh: $*" >&2
  exit 1
}

# Every setting is required. The values go into two config files as they are, so anything that
# could mean something there is refused. Messages name the setting, never its value.
for name in LIVEKIT_API_KEY LIVEKIT_API_SECRET TURN_SECRET RAILWAY_TCP_PROXY_DOMAIN RAILWAY_TCP_PROXY_PORT; do
  [ -n "${!name:-}" ] || fail "$name is not set"
  [[ ${!name} =~ ^[A-Za-z0-9._+/=-]+$ ]] || fail "$name may only contain letters, digits and . _ + / = -"
done
PORT=${PORT:-7880}
for name in PORT RAILWAY_TCP_PROXY_PORT; do
  [[ ${!name} =~ ^[0-9]{1,5}$ ]] || fail "$name must be a port number"
done
[ "$PORT" != 3478 ] || fail "PORT must not be 3478: coturn listens there"
for name in LIVEKIT_API_SECRET TURN_SECRET; do
  value=${!name}
  [ ${#value} -ge 32 ] || fail "$name must be at least 32 characters"
done

# Media between coturn and LiveKit uses the container's own address. Browsers are told $shown
# instead, and coturn swaps the two: Firefox refuses a relay, and answers, that name a loopback
# address, and Chrome can ask a guest for permission to reach "devices on your local network" when
# they name a private one. 192.0.2.1 belongs to nobody (RFC 5737), and nothing is ever sent to it.
shown=192.0.2.1
# (Railway lists 127.0.0.1 as a global address too, and coturn never relays to 169.254.x.x.)
ip=$(ip -4 -o addr show scope global | awk '{ sub("/.*", "", $4) } $4 !~ /^(127|169\.254)\./ && !n++ { print $4 }')
[ -n "$ip" ] || fail "this container has no IPv4 address to relay to"

# Only this user may read what is written here.
umask 077
conf=$(mktemp -d)

cat > "$conf/livekit.yaml" <<YAML
port: $PORT
keys:
  "$LIVEKIT_API_KEY": "$LIVEKIT_API_SECRET"
rtc:
  # One UDP port, on one address: the one coturn relays to.
  node_ip: $shown
  ips:
    includes: ["$ip/32"]
  udp_port: 7882
  # No media over plain TCP, and no switching a guest to it after a bad connection: nothing
  # outside could reach it.
  tcp_port: 0
  allow_tcp_fallback: false
  # What browsers are given, with a username and password made for each participant from the
  # secret. With this set, LiveKit doesn't send them to its default STUN servers (Google, Twilio).
  turn_servers:
    - host: $RAILWAY_TCP_PROXY_DOMAIN
      port: $RAILWAY_TCP_PROXY_PORT
      protocol: tcp
      secret: "$TURN_SECRET"
logging:
  level: info
  pion_level: error
YAML

# IPv6 too, where the host has it (Railway's private network does).
listen6=
[ ! -e /proc/net/if_inet6 ] || listen6="listening-ip=::"

cat > "$conf/turnserver.conf" <<CONF
# TCP only, on every address of the container.
listening-port=3478
listening-ip=0.0.0.0
$listen6
no-udp
no-tls

# Only with credentials LiveKit made. One set opens at most this many relays: a browser opens one
# or two for each network it is on, and again when it reconnects.
use-auth-secret
static-auth-secret=$TURN_SECRET
realm=tapry
user-quota=50

# Relays to this container and nowhere else: not the platform's private network, its metadata
# address, or 127.0.0.1. The only UDP ports here are LiveKit's and other guests' relays, where
# WebRTC drops what isn't part of the call. An allowed address wins over a denied one.
relay-ip=$ip
external-ip=$shown/$ip
allowed-peer-ip=$ip
denied-peer-ip=0.0.0.0-255.255.255.255
denied-peer-ip=::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
no-multicast-peers
no-tcp-relay

# The default is one thread for each of the host's processors, however many this container may use.
relay-threads=4
pidfile=$conf/turnserver.pid
# At start it still warns about a missing certificate, which is not used here.
log-min-level=warning
CONF

# Asked to stop (a new deployment): end both at once. Nothing here is worth saving, and browsers
# then rejoin by themselves in a few seconds. A polite goodbye from LiveKit tells them not to.
trap 'kill -KILL $(jobs -p) 2> /dev/null; exit 0' TERM INT

livekit-server --config "$conf/livekit.yaml" &
livekit=$!
turnserver -c "$conf/turnserver.conf" --log-file=stdout &
coturn=$!

code=0
wait -n "$livekit" "$coturn" || code=$?
if kill -0 "$livekit" 2> /dev/null; then stopped=coturn; else stopped=LiveKit; fi
fail "$stopped stopped (exit code $code), so the container stops too"
