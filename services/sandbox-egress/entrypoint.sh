#!/bin/sh
# services/sandbox-egress/entrypoint.sh
#
# App-level launch for the sandbox egress proxy. `docker-entrypoint.sh`
# runs first and installs the IP-layer SSRF firewall; we render the
# tinyproxy config (open egress by default, a default-deny allowlist when the
# operator sets SANDBOX_EGRESS_ALLOWLIST, or open egress that refuses the hosts
# named in SANDBOX_EGRESS_DENIED_HOSTS) and supervise foreground tinyproxy
# alongside the DNS forwarder.

set -e

# Operator opt-in lockdown. SANDBOX_EGRESS_ALLOWLIST is one hostname regex
# per line, or `|`-separated for compose-friendly single-line env values.
#   non-empty      => default-deny: only matching hosts are proxied.
#   unset or empty => open egress: no hostname filtering at all, unless
#                     SANDBOX_EGRESS_DENIED_HOSTS names hosts to refuse.
# The IP-layer SSRF firewall (IMDS + link-local + RFC1918 REJECT, installed
# by docker-entrypoint.sh) applies in EVERY mode. LLM traffic never transits
# this proxy either way (NO_PROXY=sandbox-llm-gateway on the runtime containers).
if [ -n "$SANDBOX_EGRESS_ALLOWLIST" ] && [ -n "$SANDBOX_EGRESS_DENIED_HOSTS" ]; then
  echo "[sandbox-egress] FATAL: SANDBOX_EGRESS_ALLOWLIST and SANDBOX_EGRESS_DENIED_HOSTS are both set; an allow-list already refuses every host it does not name, so set one of them"
  exit 1
fi
if [ -n "$SANDBOX_EGRESS_ALLOWLIST" ]; then
  echo "$SANDBOX_EGRESS_ALLOWLIST" | tr '|' '\n' > /etc/tinyproxy/allowlist
  FILTER_BLOCK='# Host-name allow-list (default-deny), rendered from SANDBOX_EGRESS_ALLOWLIST.
FilterDefaultDeny Yes
FilterCaseSensitive No
FilterExtended Yes
FilterURLs Off
Filter "/etc/tinyproxy/allowlist"'
  EGRESS_MODE=allowlist
elif [ -n "$SANDBOX_EGRESS_DENIED_HOSTS" ]; then
  # Hosts the proxy refuses, whatever else it serves: the package registries a
  # node's own caches replace, so that a package manager that ignores its
  # configuration fails visibly instead of installing around the cache.
  # SANDBOX_EGRESS_DENIED_HOSTS is a list of host names separated by commas or
  # `|`. Each also covers its subdomains: the proxy answers it 403, and the DNS
  # forwarder answers it NXDOMAIN, so a client that resolves through the proxy
  # and then connects by address fails at the name. Names, not regexes: a
  # value that is not a plain host name stops the start, as does a list that
  # names none. It is refused beside an allow-list, which already refuses every
  # host it does not name.
  DENIED_HOSTS=""
  : > /etc/tinyproxy/denylist
  set -f
  for _host in $(echo "$SANDBOX_EGRESS_DENIED_HOSTS" | tr ',|' '  '); do
    case "$_host" in
      '' | *[!A-Za-z0-9.-]* | .* | *. | *..* | -* | *- | *.-* | *-.*)
        echo "[sandbox-egress] FATAL: SANDBOX_EGRESS_DENIED_HOSTS must be host names separated by commas, such as registry.npmjs.org,pypi.org; got '${_host}'"
        exit 1 ;;
      *.*) ;;
      *)
        echo "[sandbox-egress] FATAL: SANDBOX_EGRESS_DENIED_HOSTS names '${_host}', which is no host name with a domain"
        exit 1 ;;
    esac
    _host="$(echo "$_host" | tr '[:upper:]' '[:lower:]')"
    DENIED_HOSTS="${DENIED_HOSTS} ${_host}"
    # The host and every subdomain of it, as extended regexes. One trailing dot
    # is covered: tinyproxy matches the host as the client wrote it, and
    # `registry.npmjs.org.` resolves to the same address as the name without it.
    printf '(^|\\.)%s\\.?$\n' "$(echo "$_host" | sed 's/\./\\./g')" >> /etc/tinyproxy/denylist
  done
  set +f
  if [ -z "$DENIED_HOSTS" ]; then
    echo "[sandbox-egress] FATAL: SANDBOX_EGRESS_DENIED_HOSTS is set but names no host"
    exit 1
  fi
  FILTER_BLOCK='# Host-name deny-list (everything else is open), rendered from SANDBOX_EGRESS_DENIED_HOSTS.
FilterDefaultDeny No
FilterCaseSensitive No
FilterExtended Yes
FilterURLs Off
Filter "/etc/tinyproxy/denylist"'
  EGRESS_MODE=denylist
else
  # Omit the Filter directive entirely. tinyproxy 1.11.x treats an EMPTY
  # filter file with FilterDefaultDeny Yes as deny-everything, and exits
  # EX_DATAERR when the Filter path doesn't exist — leaving the directive
  # out is the only unambiguous "no hostname filtering" configuration.
  FILTER_BLOCK='# Open egress: no hostname filter (SANDBOX_EGRESS_ALLOWLIST unset or empty).'
  EGRESS_MODE=open
fi
export FILTER_BLOCK

# Connections the proxy serves at once, for the whole fleet (tinyproxy
# MaxClients). Past it, tinyproxy refuses new connections and installs and
# page loads fail with resets. Each connection holds a thread and two
# descriptors (client and upstream), so compose sizes the container's pids
# and open-file limits for the default; a raised value needs them raised too.
MAX_CLIENTS="${SANDBOX_EGRESS_MAX_CLIENTS:-2000}"
case "$MAX_CLIENTS" in
  '' | *[!0-9]* | 0*)
    echo "[sandbox-egress] FATAL: SANDBOX_EGRESS_MAX_CLIENTS must be a whole number of connections above 0; got '${MAX_CLIENTS}'"
    exit 1 ;;
esac
export MAX_CLIENTS
# A Kubernetes Pod spec sets no open-file limit, and a container runtime's
# default soft limit can be as low as 1024: raise the soft limit to what the
# connections need, as far as the hard limit allows (no privilege needed).
_need_files=$((MAX_CLIENTS * 2 + 64))
_open_files="$(ulimit -n)"
if [ "$_open_files" != unlimited ] && [ "$_need_files" -gt "$_open_files" ]; then
  _hard_files="$(ulimit -H -n 2>/dev/null || echo unknown)"
  _want_files="$_need_files"
  if [ "$_hard_files" != unlimited ] && [ "$_hard_files" -lt "$_want_files" ] 2>/dev/null; then
    _want_files="$_hard_files"
  fi
  if [ "$_want_files" -gt "$_open_files" ] && ulimit -S -n "$_want_files" 2>/dev/null; then
    echo "[sandbox-egress] raised the open-file limit from ${_open_files} to ${_want_files} for ${MAX_CLIENTS} connections"
    _open_files="$(ulimit -n)"
  fi
fi
if [ "$_open_files" != unlimited ] && [ "$_need_files" -gt "$_open_files" ]; then
  echo "[sandbox-egress] WARN: ${MAX_CLIENTS} connections need about ${_need_files} open files, more than this container's limit of ${_open_files} allows; raise its nofile ulimit or lower SANDBOX_EGRESS_MAX_CLIENTS"
fi

# Outbound proxies. OUTBOUND_PROXY_URLS lists the HTTP proxies the platform
# sends its requests to other websites through (the backend reads the same
# value); unset or blank, tinyproxy connects to destinations itself. Set, a
# squid hop on 127.0.0.1:3129 takes every request tinyproxy has admitted and
# sends it on through the next proxy in turn, passing over one that stops
# answering. outbound-proxies.awk reads the list with the backend's grammar
# and refusals: a malformed entry stops the start rather than letting
# sessions out unproxied, and no message repeats an entry, which may hold a
# password.
if ! OUTBOUND_PEERS="$(printf '%s\n' "${OUTBOUND_PROXY_URLS:-}" | LC_ALL=C awk -f /etc/sandbox-egress/outbound-proxies.awk)"; then
  echo "[sandbox-egress] FATAL: ${OUTBOUND_PEERS}"
  exit 1
fi
if [ -n "$OUTBOUND_PEERS" ]; then
  export OUTBOUND_PEERS
  # The rendered config holds the proxies' passwords: readable by root, which
  # starts squid, and by nobody else; it is never printed.
  (
    umask 077
    envsubst '${OUTBOUND_PEERS}' \
      < /etc/sandbox-egress/squid.conf.template > /etc/sandbox-egress/squid.conf
  )
  UPSTREAM_BLOCK='Upstream http 127.0.0.1:3129'
else
  UPSTREAM_BLOCK='# No upstream: OUTBOUND_PROXY_URLS lists no proxy.'
fi
export UPSTREAM_BLOCK

# Explicit SHELL-FORMAT so envsubst only ever substitutes ${FILTER_BLOCK},
# ${MAX_CLIENTS} and ${UPSTREAM_BLOCK}; a future literal `$` in the template
# can't be silently eaten.
envsubst '${FILTER_BLOCK} ${MAX_CLIENTS} ${UPSTREAM_BLOCK}' \
  < /etc/tinyproxy/tinyproxy.conf.template > /etc/tinyproxy/tinyproxy.conf

echo "[sandbox-egress] starting tinyproxy on :3128 (egress mode: ${EGRESS_MODE}, at most ${MAX_CLIENTS} connections)"
if [ "$EGRESS_MODE" = allowlist ]; then
  echo "[sandbox-egress] CONNECT allow-list:"
  sed 's/^/  /' /etc/tinyproxy/allowlist
elif [ "$EGRESS_MODE" = denylist ]; then
  echo "[sandbox-egress] open egress except the hosts below and their subdomains, which are refused (the proxy answers 403, the DNS forwarder NXDOMAIN):"
  for _host in $DENIED_HOSTS; do echo "  ${_host}"; done
else
  echo "[sandbox-egress] open egress: CONNECT to any public host on :443 (IP-layer SSRF firewall still blocks IMDS/RFC1918; set SANDBOX_EGRESS_ALLOWLIST to restrict)"
fi
if [ -n "$OUTBOUND_PEERS" ]; then
  # Host and port only: the credentials stay in the squid config.
  echo "[sandbox-egress] outbound proxies, used in turn through the squid hop on 127.0.0.1:3129 (OUTBOUND_PROXY_URLS):"
  printf '%s\n' "$OUTBOUND_PEERS" | awk '{ print "  http://" $2 ":" $4 }'
fi
echo "[sandbox-egress] config:"
sed 's/^/  /' /etc/tinyproxy/tinyproxy.conf

# Supervision. This shell (PID 1) runs dnsmasq, tinyproxy and, when outbound
# proxies are listed, the squid hop in the background and watches them. Any
# one exiting on its own stops the others and exits non-zero, so the restart
# policy brings the container back whole: nested containers and BuildKit RUN
# steps resolve names only through this dnsmasq, so a proxy left serving
# without it is a silent DNS outage for every session, and a tinyproxy left
# serving without its hop fails every request. A trap forwards INT/TERM to
# them all, so `docker stop` gives them a clean shutdown (drained CONNECT
# tunnels) instead of the SIGKILL that follows the grace period, and the shell
# then exits with tinyproxy's status. The trap is set before any starts, and
# the stop path signals them all again, so a stop that arrives while they are
# starting still reaches each. (Not `exec tinyproxy`: that replaces the shell
# and with it the trap — shell traps do not survive exec — so dnsmasq would
# never be watched or stopped.)
#
# errexit is switched off from here on: when the trap fires mid-`wait`, POSIX
# `wait` returns 128+signal (143) and `set -e` would exit PID 1 right there —
# before the forwarded TERM is acted on and before the reaping `wait` — which
# tears down the pid namespace and SIGKILLs the children anyway.
set +e
STOPPING=
DNSMASQ_PID=
TINYPROXY_PID=
SQUID_PID=
NAP_PID=
PROBE_PID=
trap 'STOPPING=1; kill -TERM $TINYPROXY_PID $DNSMASQ_PID $SQUID_PID $NAP_PID $PROBE_PID 2>/dev/null' INT TERM

# Whether a child still runs. /proc answers without signalling it: tinyproxy
# runs as nobody, and root may signal it only while it holds KILL. `kill -0`
# stands in where there is no /proc. Once the shell has reaped a child, it is
# gone from both.
running() {
  if [ -d /proc/self ]; then
    [ -d "/proc/$1" ]
  else
    kill -0 "$1" 2>/dev/null
  fi
}

# DNS forwarder for the internal sandbox network. The runtime session and its
# nested DinD containers live on `tale-sandbox-net` (internal-only) and cannot
# resolve external hostnames — their embedded DNS forwards to public resolvers
# that the internal bridge can't reach, so things like `example.com` or
# `deb.debian.org` fail to resolve. This proxy is dual-homed (also on a network
# with real egress), so its own resolver (`/etc/resolv.conf` -> 127.0.0.11)
# resolves the public internet. Run dnsmasq forwarding to it, listening on all
# interfaces so the sandbox side can point its resolver here. `--bind-dynamic`
# also binds interfaces that appear later; `-u root` since :53 is privileged and
# the entrypoint still runs as root at this point.
#
# `--cache-size=4096`: every session, nested container and build step of the
# fleet resolves through this one forwarder, and dnsmasq's default cache of
# 150 names evicts entries long before their TTLs run out, sending repeat
# lookups upstream again; 4096 names take well under 1 MB. `--host-record`
# gives the health probe a name dnsmasq answers from its own configuration, so
# the probe proves the forwarder answers on :53 without depending on an
# upstream resolver (nothing under `.invalid` exists in public DNS).
echo "[sandbox-egress] starting dnsmasq DNS forwarder on :53 (internal-network external resolution)"
#
# Hosts the proxy refuses (SANDBOX_EGRESS_DENIED_HOSTS) get no address here
# either: `--address=/<host>/` with no address answers NXDOMAIN for the host
# and its subdomains, so a client that resolves through this forwarder and then
# connects by address fails at the name. Names were validated above, so the
# word splitting below is of plain host names.
_refuse=""
for _host in ${DENIED_HOSTS:-}; do _refuse="${_refuse} --address=/${_host}/"; done
# shellcheck disable=SC2086
dnsmasq --keep-in-foreground --bind-dynamic --no-hosts -u root \
  --cache-size=4096 --host-record=sandbox-egress-health.invalid,127.0.0.1 \
  $_refuse &
DNSMASQ_PID=$!

# The squid hop starts before tinyproxy, which hands it every request. It
# runs in the foreground (-N) as a single process with no helper, reads its
# config as root and then serves as the `squid` user; `-d 1` sends its
# operational messages (a proxy marked dead or revived) to the container log.
if [ -n "$OUTBOUND_PEERS" ]; then
  squid -N -d 1 -f /etc/sandbox-egress/squid.conf &
  SQUID_PID=$!
fi

# tinyproxy logs to its stdout, which is the container log, so nothing else
# needs to run beside it.
tinyproxy -d -c /etc/tinyproxy/tinyproxy.conf &
TINYPROXY_PID=$!

# Public lookups, watched. The health probe asks dnsmasq for a name it answers
# from its own configuration, so a forwarder whose upstream fails (a resolver
# the fence refuses, a daemon resolver that went away) still reads healthy
# while no session reaches any host by name and tinyproxy answers every
# CONNECT with "Unable to connect". Once a minute the loop below asks dnsmasq
# for a public name, the path every session, nested container and build step
# resolves through, and says when that fails: at the first failure, after
# every 30 more in a row (half an hour), and when lookups answer again, with
# the count. It never stops the proxy or fails the health probe: on a host
# without public DNS on purpose, sessions still work offline, and a failing
# health probe would hold back the sandbox service, which waits for this one.
DNS_PROBE_NAME=example.com
DNS_PROBE_FAILURES=0
probe_public_lookup() {
  nslookup -type=a -timeout=2 "$DNS_PROBE_NAME" 127.0.0.1 >/dev/null 2>&1 &
  PROBE_PID=$!
  wait "$PROBE_PID"
  _probe_status=$?
  PROBE_PID=
  if [ -n "$STOPPING" ]; then
    return 0
  fi
  if [ "$_probe_status" -eq 0 ]; then
    if [ "$DNS_PROBE_FAILURES" -gt 0 ]; then
      echo "[sandbox-egress] public lookups answer again (${DNS_PROBE_NAME} through dnsmasq) after ${DNS_PROBE_FAILURES} failed checks"
      DNS_PROBE_FAILURES=0
    fi
    return 0
  fi
  DNS_PROBE_FAILURES=$((DNS_PROBE_FAILURES + 1))
  if [ $((DNS_PROBE_FAILURES % 30)) -eq 1 ]; then
    echo "[sandbox-egress] WARN: a public lookup failed (${DNS_PROBE_NAME} through dnsmasq; ${DNS_PROBE_FAILURES} failed checks in a row): sessions reach no host by name; check the daemon's DNS resolver and the DNS rules this container logged at its start"
  fi
}

# Check on them every two seconds. The `wait` on the nap is what reaps a child
# that exited, and a signal interrupts it at once. Every 30th turn (a minute)
# runs the lookup probe, the first one ten seconds after the start.
DNS_PROBE_TURN=25
while [ -z "$STOPPING" ] && running "$TINYPROXY_PID" && running "$DNSMASQ_PID" \
  && { [ -z "$SQUID_PID" ] || running "$SQUID_PID"; }; do
  sleep 2 &
  NAP_PID=$!
  wait "$NAP_PID"
  NAP_PID=
  DNS_PROBE_TURN=$((DNS_PROBE_TURN + 1))
  if [ -z "$STOPPING" ] && [ "$DNS_PROBE_TURN" -ge 30 ]; then
    DNS_PROBE_TURN=0
    probe_public_lookup
  fi
done

if [ -n "$STOPPING" ]; then
  # shellcheck disable=SC2086 # SQUID_PID is empty when no hop runs
  kill -TERM "$TINYPROXY_PID" "$DNSMASQ_PID" $SQUID_PID 2>/dev/null
  wait "$TINYPROXY_PID"
  rc=$?
  # A second signal interrupts `wait` before tinyproxy has exited; wait on it
  # again so its shutdown is reaped before the shell exits.
  wait "$TINYPROXY_PID" 2>/dev/null
  wait
  exit "$rc"
fi

if ! running "$TINYPROXY_PID"; then
  DEAD=tinyproxy
  DEAD_PID=$TINYPROXY_PID
elif ! running "$DNSMASQ_PID"; then
  DEAD=dnsmasq
  DEAD_PID=$DNSMASQ_PID
else
  DEAD=squid
  DEAD_PID=$SQUID_PID
fi
wait "$DEAD_PID"
rc=$?
echo "[sandbox-egress] FATAL: ${DEAD} exited with status ${rc}; stopping the proxy so the container restarts whole"
# shellcheck disable=SC2086 # SQUID_PID is empty when no hop runs
kill -TERM "$TINYPROXY_PID" "$DNSMASQ_PID" $SQUID_PID 2>/dev/null
wait
if [ "$rc" -eq 0 ]; then
  rc=1
fi
exit "$rc"
