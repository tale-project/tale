#!/bin/sh
# services/sandbox-runtime/entrypoint.sh
#
# Entrypoint of the sandbox runtime image. Dispatches on the single positional
# arg the spawner passes and `exec`s the long-lived process, so container
# signals (SIGTERM on stop) reach it directly:
#
#   daemon          — a persistent SESSION container: brings up the workspace
#                     skeleton, optionally the inner dockerd (TALE_DIND=1), the
#                     transparent-egress redirect (TALE_TRANSPARENT_EGRESS=1), then
#                     execs `tini -g -- node --disable-sigusr1 runnerd.mjs` (see
#                     services/sandbox/src/session/docker-session-args.ts and
#                     backend/kubernetes/k8s-session-pod-spec.ts).
#   egress-sidecar  — the K8s native sidecar: installs the OUTPUT REDIRECT into
#                     the shared pod netns as root, then runs redsocks.
#
# Anything else is a bad invocation and exits 65 — there is no per-call
# language lane any more (every sandbox run is a session; runnerd stages
# files, installs deps and runs commands over HTTP).
#
# Env (set by the spawner):
#   HTTPS_PROXY / HTTP_PROXY  -> http://sandbox-egress:3128
#   TALE_DIND / TALE_TRANSPARENT_EGRESS  -> feature signals
#   TALE_SHM_SIZE  -> size of a tmpfs mounted on /dev/shm while still root (Incus)
#   TALE_END_WITH_RUNNERD  -> end the whole container when runnerd's supervisor
#                     ends (Incus: its init waits for every orphan)
#   TALE_REGISTRY_CACHE_NPM / TALE_REGISTRY_CACHE_PYPI  -> the node's package
#                     registry caches (Incus): written into the home as the
#                     package managers' config files (write_registry_cache_files)
#   TALE_RUNNERD_TOKEN / TALE_SESSION_ENV  -> runnerd auth + seed env; the
#                     token is moved off the environment onto fd 9 before
#                     anything runs (TALE_RUNNERD_TOKEN_FD, see the daemon
#                     dispatch)
#   TALE_RUNNERD_INCARNATION  -> creation stamp runnerd names in its answers
#
# Conventions:
#   - The session workspace is /agent (host bind / PVC). HOME and the
#     per-session dependency roots live under /agent/.runtime/ so they survive
#     every exec and container restart within the session.
#   - Exec temp is /agent/.runtime/tmp (set aside at every container start
#     and deleted in the background; the Docker spawner moves it out on stop).
#
# Exit codes:
#   65  = bad invocation (unknown dispatch arg)
#   otherwise the exec'd process's own exit status

set -e

# ---------------------------------------------------------------------------
# Docker-in-container (DinD) helpers — used only when the spawner launches the
# session with TALE_DIND=1 (a sysbox/kata tier with SANDBOX_DOCKER_IN_CONTAINER;
# nosemgrep: tools.opengrep.rules.trailofbits.generic.container-user-root.container-user-root -- intentional: documents the DinD-only `--user 0:0` start (drops to uid 10001 once dockerd is up); this is descriptive prose, not a container invocation
# see config.ts + session/session-profile.ts). The container then starts as root
# (--user 0:0) so it can run an inner dockerd; we drop back to uid 10001 for
# runnerd. Everything here is dead code on the default (non-DinD) path.
# ---------------------------------------------------------------------------

# Selected before dockerd starts from observed outer networking and the planned
# organization build bridge. Never trust inherited selected values for root networking.
TALE_DIND_INNER_POOL=""
TALE_DIND_INNER_BIP=""

# iptables/ip6tables live in /usr/sbin, which the image ENV PATH deliberately
# drops (keeps sbin tools off the agent PATH); call them by absolute path.
_IPTABLES=/usr/sbin/iptables
_IPTABLES_RESTORE=/usr/sbin/iptables-restore
# The resolver the session's DNS DNAT is gated on (Docker's embedded one).
_RESOLV_CONF=/etc/resolv.conf
_REDSOCKS=/usr/sbin/redsocks
_IP6TABLES=/usr/sbin/ip6tables
# iproute2 `ip`, used by the SESSION transparent-egress path to add a default
# route (see _ensure_default_route). Also in /usr/sbin (dropped from PATH).
_IP=/usr/sbin/ip
_GETENT=/usr/bin/getent
_DOCKER=/usr/bin/docker
_DOCKERD=/usr/bin/dockerd
# util-linux `mount`, for the session's /dev/shm (see mount_session_shm).
_MOUNT=/usr/bin/mount

# The organization bridge attaches after readiness, so the spawner supplies its
# inspected IPv4 subnets before startup. Legacy spawners already attached both
# outer interfaces; accept absent hints only when routes prove that topology.
# Python runs from the immutable image in isolated mode: workspace PATH and
# PYTHONPATH are user-controlled by the time this root helper runs.
# Keep the quoted heredoc outside command substitution: older POSIX shells
# otherwise parse Python quotes as shell syntax before any dispatch can run.
_observe_inner_docker_pool() {
  /usr/local/bin/python3 -I - "$_IP" "$_GETENT" "${TALE_BUILDKIT_NETWORK_SUBNETS:-}" "${TALE_BUILDKITD_ENDPOINT:-}" "${TALE_DIND_INNER_POOL_OVERRIDE:-}" <<'PY'
import ipaddress
import json
import os
import re
import selectors
import stat
import subprocess
import sys
import time
from urllib.parse import urlsplit


def command_output(arguments, label, deadline):
    if time.monotonic() >= deadline:
        raise TimeoutError(f"{label} timed out")
    with subprocess.Popen(
        arguments,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as process:
        try:
            data = bytearray()
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not selector.select(remaining):
                        raise TimeoutError(f"{label} timed out")
                    chunk = os.read(process.stdout.fileno(), 65536)
                    if not chunk:
                        break
                    data.extend(chunk)
                    if len(data) > 1024 * 1024:
                        raise ValueError(f"{label} exceeds 1 MiB")
            if process.wait(timeout=max(0.01, deadline - time.monotonic())) != 0:
                raise ValueError(f"{label} command failed")
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
    return data.decode("utf-8")


def inventory(binary, arguments, label, deadline, problems):
    try:
        records = json.loads(command_output([binary, "-j", "-4", *arguments], label, deadline))
        if not isinstance(records, list) or len(records) > 4096:
            raise ValueError("invalid list")
        return records
    except (TimeoutError, subprocess.TimeoutExpired):
        problems.append(f"{label} timed out")
        return []
    except (OSError, ValueError):
        problems.append(f"{label} unavailable or invalid")
        return []


def add_ip(value, occupied):
    if not isinstance(value, str):
        raise ValueError("invalid IP address")
    address = ipaddress.ip_address(value)
    if isinstance(address, ipaddress.IPv6Address):
        address = address.ipv4_mapped
    if address is not None:
        occupied.append(ipaddress.IPv4Network(f"{address}/32"))


def has_inner_docker_state():
    try:
        state = os.lstat("/var/lib/docker/network/files/local-kv.db")
        return stat.S_ISREG(state.st_mode) and state.st_uid == os.geteuid() and state.st_mode & 0o022 == 0 and state.st_size > 0
    except OSError:
        return False


def choose_pool():
    occupied, problems, outer_interfaces = [], [], set()
    configured = None
    if sys.argv[5]:
        try:
            configured = ipaddress.IPv4Network(sys.argv[5])
            private_ranges = map(ipaddress.IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
            if configured.prefixlen != 16 or not any(configured.subnet_of(private) for private in private_ranges):
                raise ValueError("not a private /16")
        except ValueError:
            raise ValueError("configured inner Docker pool must be a canonical RFC1918 /16") from None

    raw_hints = sys.argv[3]
    if raw_hints:
        hints = json.loads(raw_hints)
        if not isinstance(hints, list) or not 1 <= len(hints) <= 64:
            raise ValueError("invalid planned build-network subnet list")
        for hint in hints:
            if not isinstance(hint, str) or "/" not in hint:
                raise ValueError("invalid planned build-network subnet")
            occupied.append(ipaddress.IPv4Network(hint))

    # Pod routes can expose only a /32 and a link-local next hop. Interface
    # prefixes, resolver IPs and configured Service endpoints are independent
    # observations; none reveals the cluster's entire invisible Service CIDR.
    # All subprocess observations share one startup budget and bounded output.
    deadline = time.monotonic() + 5
    routes = inventory(sys.argv[1], ["route", "show", "table", "all"], "outer route inventory", deadline, problems)
    inner_bridges = {}
    retained_state = has_inner_docker_state()
    for interface in inventory(sys.argv[1], ["-d", "addr", "show"], "outer address inventory", deadline, problems):
        if not isinstance(interface, dict) or not isinstance(interface.get("addr_info"), list):
            problems.append("outer address inventory contains an invalid interface")
            continue
        name = interface.get("ifname")
        if isinstance(name, str) and re.fullmatch(r"eth[0-9]+", name):
            outer_interfaces.add(name)
        # K8s container restarts retain the Pod netns and Docker's bridges.
        # A name alone proves nothing: also require a Linux bridge and protected
        # inner-daemon state. Custom bridge names remain occupied; no workspace
        # marker or arbitrary bridge is accepted as evidence of Docker ownership.
        details = interface.get("linkinfo")
        inner = retained_state and isinstance(name, str) and re.fullmatch(r"docker0|br-[0-9a-f]{12}", name) and isinstance(details, dict) and details.get("info_kind") == "bridge"
        for address in interface["addr_info"]:
            try:
                if not isinstance(address, dict) or address.get("family") != "inet":
                    raise ValueError("invalid IPv4 address")
                local, prefix = address.get("local"), address.get("prefixlen")
                if not isinstance(local, str) or type(prefix) is not int or not 0 <= prefix <= 32:
                    raise ValueError("invalid IPv4 prefix")
                network = ipaddress.IPv4Interface(f"{local}/{prefix}").network
                if inner:
                    inner_bridges.setdefault(name, []).append(network)
                else:
                    occupied.append(network)
            except ValueError:
                problems.append("outer address inventory contains an invalid IPv4 prefix")

    for route in routes:
        if not isinstance(route, dict):
            problems.append("outer route inventory contains an invalid row")
            continue
        device = route.get("dev")
        if device is not None and not isinstance(device, str):
            problems.append("outer route inventory contains an invalid interface")
        if isinstance(device, str) and re.fullmatch(r"eth[0-9]+", device):
            outer_interfaces.add(device)
        try:
            destination = route.get("dst")
            if not isinstance(destination, str):
                raise ValueError("missing destination")
            if destination not in ("default", "0.0.0.0/0"):
                network = ipaddress.IPv4Network(destination)
                prefixes = inner_bridges.get(device, []) if isinstance(device, str) else []
                # Only the bridge's own kernel-connected/local routes can be
                # ignored. Static and unrelated routes remain real exclusions.
                if route.get("protocol") != "kernel" or not any(network.subnet_of(prefix) for prefix in prefixes):
                    occupied.append(network)
        except ValueError:
            problems.append("outer route inventory contains an invalid destination")
        # The default route is not itself an exclusion, but its next hop is.
        next_hops = route.get("nexthops", [])
        if not isinstance(next_hops, list):
            problems.append("outer route inventory contains invalid next hops")
            next_hops = []
        hops = [route, *next_hops]
        for hop in hops:
            try:
                if not isinstance(hop, dict):
                    raise ValueError("invalid next hop")
                if "gateway" in hop:
                    add_ip(hop["gateway"], occupied)
            except ValueError:
                problems.append("outer route inventory contains an invalid gateway")

    if not raw_hints and sys.argv[4] and len(outer_interfaces) < 2:
        raise ValueError("planned build-network subnets are required before delayed attachment")

    try:
        with open("/etc/resolv.conf", "rb") as resolver:
            data = resolver.read(65537)
        if len(data) > 65536:
            raise ValueError("resolver inventory exceeds 64 KiB")
        for line in data.decode("utf-8").splitlines():
            fields = line.split("#", 1)[0].split(";", 1)[0].split()
            if fields and fields[0] == "nameserver":
                try:
                    if len(fields) != 2:
                        raise ValueError("invalid nameserver")
                    add_ip(fields[1], occupied)
                except ValueError:
                    problems.append("resolver inventory contains an invalid nameserver")
    except (OSError, ValueError):
        problems.append("resolver inventory unavailable or invalid")

    resolved_hosts = set()
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "TALE_GATEWAY_URL"):
        value = os.environ.get(key)
        if not value:
            continue
        try:
            host = urlsplit(value).hostname
            if not host or len(host) > 253:
                raise ValueError("invalid endpoint host")
            if host in resolved_hosts:
                continue
            try:
                add_ip(host, occupied)
            except ValueError:
                output = command_output([sys.argv[2], "ahostsv4", host], f"{key} IPv4 resolution", deadline)
                lines = output.splitlines()
                if not lines or len(lines) > 4096:
                    raise ValueError("invalid resolved addresses")
                for line in lines:
                    fields = line.split()
                    if not fields:
                        continue
                    try:
                        add_ip(fields[0], occupied)
                    except ValueError:
                        problems.append(f"{key} IPv4 resolution contains an invalid address")
            resolved_hosts.add(host)
        except (OSError, ValueError, TimeoutError, subprocess.TimeoutExpired):
            problems.append(f"{key} IPv4 resolution unavailable or invalid")

    if configured:
        if any(configured.overlaps(outer) for outer in occupied):
            raise ValueError("configured inner Docker pool overlaps an observed outer network or endpoint")
        if problems:
            print("[entrypoint] WARN: using configured inner Docker pool with incomplete observations: " + "; ".join(dict.fromkeys(problems)), file=sys.stderr)
        return f"{configured} {configured.network_address + 1}/24"
    if problems:
        raise ValueError("; ".join(dict.fromkeys(problems)))

    candidates = ["172.31.0.0/16"]
    candidates.extend(f"172.{part}.0.0/16" for part in range(16, 31))
    candidates.extend(f"10.{part}.0.0/16" for part in range(256))
    candidates.append("192.168.0.0/16")
    for candidate in candidates:
        network = ipaddress.IPv4Network(candidate)
        if not any(network.overlaps(outer) for outer in occupied):
            return f"{network} {network.network_address + 1}/24"
    raise ValueError("no non-overlapping private /16 remains for inner Docker")


try:
    print(choose_pool())
except (OSError, ValueError, TimeoutError, subprocess.TimeoutExpired) as error:
    print(f"[entrypoint] FATAL: cannot select inner Docker network: {error}", file=sys.stderr)
    sys.exit(1)
PY
}

select_inner_docker_pool() {
  if ! _inner_network="$(_observe_inner_docker_pool)"; then
    exit 1
  fi
  TALE_DIND_INNER_POOL="${_inner_network%% *}"
  TALE_DIND_INNER_BIP="${_inner_network#* }"
  export TALE_DIND_INNER_POOL TALE_DIND_INNER_BIP
  echo "[entrypoint] inner Docker network selected: ${TALE_DIND_INNER_POOL}"
}

# Dedicated low-priv uid redsocks runs as on the SESSION transparent-egress path,
# so the OUTPUT owner-match loop-breaker has a stable owner to exempt (see
# _install_session_output_redirect). Must match the `redsocks` user in the
# Dockerfile. Nested Docker reuses this same relay across engine activations.
TALE_REDSOCKS_UID="${TALE_REDSOCKS_UID:-10002}"
# redsocks config path for the session path. /tmp is the writable tmpfs even when
# the non-DinD session keeps a read-only root, so write it there (not /etc, which
# is read-only on that path).
TALE_REDSOCKS_CONF=/tmp/redsocks.conf
# Set once redsocks is launched (by either the DinD inner path or the session
# path) so the session path never double-launches it on a DinD session.
TALE_REDSOCKS_STARTED=""

# Resolve a proxy URL's host to an IP. CRITICAL: the session reaches the egress
# proxy by its Docker DNS name (e.g. http://sandbox-egress:3128), but INNER
# build containers are on the inner docker network and can't resolve outer
# Docker names — so a hostname proxy makes every inner apt/apk/pip fail with
# "temporary error" / "connection closed prematurely". Rewriting the host to its
# IP (resolved here, in the session netns) makes the proxy reachable from inner
# containers (the IP routes via the inner NAT to tale-sandbox-net). Falls back to
# the original URL if it's already an IP or resolution fails.
_proxy_to_ip() {
  _url="$1"
  [ -n "$_url" ] || return 0
  _hostport="${_url#*://}"            # sandbox-egress:3128
  _scheme="${_url%%://*}"             # http
  _host="${_hostport%%:*}"            # sandbox-egress
  _rest="${_hostport#"$_host"}"       # :3128 (preserve port if any)
  # Already an IP? leave it.
  case "$_host" in
    *[!0-9.]*) ;; # has non-digit/dot → a hostname, resolve it
    *) printf '%s' "$_url"; return 0 ;;
  esac
  # The egress container can be restarting or its name not yet registered
  # with Docker's resolver when a session boots; one miss would leave the
  # session without transparent egress for its whole life. Ask again for a
  # few seconds before giving up (no wait at all when the first answer comes).
  _ip=""
  for _wait in 0 1 2 2; do
    [ "$_wait" -gt 0 ] && sleep "$_wait"
    _ip="$(getent hosts "$_host" 2>/dev/null | awk 'NR==1{print $1}')"
    [ -n "$_ip" ] && break
  done
  if [ -n "$_ip" ]; then
    printf '%s://%s%s' "$_scheme" "$_ip" "$_rest"
  else
    printf '%s' "$_url"
  fi
}

# Egress proxy endpoint (IP + port), resolved once in the session netns. The
# session reaches the proxy by Docker DNS name (sandbox-egress:3128); we resolve
# it to an IP that inner containers can also route to. The same host also serves
# DNS on :53. Sets TALE_EGRESS_IP / TALE_EGRESS_PORT (IP empty if unresolved).
resolve_egress_endpoint() {
  _u="$(_proxy_to_ip "${HTTP_PROXY:-${HTTPS_PROXY:-}}")"
  _hp="${_u#*://}"
  TALE_EGRESS_IP="${_hp%%:*}"
  _p="${_hp#*:}"
  TALE_EGRESS_PORT="${_p%%/*}"
  case "${TALE_EGRESS_PORT}" in '' | *[!0-9]*) TALE_EGRESS_PORT=3128 ;; esac
  case "${TALE_EGRESS_IP}" in '' | *[!0-9.]*) TALE_EGRESS_IP='' ;; esac
}

# Transparent egress for nested containers. We deliberately do NOT inject
# HTTP(S)_PROXY env into inner containers: that hijacks ALL their HTTP traffic
# including localhost/sibling — busybox wget (e.g. a Caddy self healthcheck
# against 127.0.0.1) ignores no_proxy and proxies it, so the check can never
# reach itself — and proxy env can't carry DNS at all. Instead redsocks tunnels
# inner *public* TCP through the egress proxy transparently while internal /
# private traffic stays direct, and the egress proxy's dnsmasq (wired via the
# inner daemon's --dns) resolves external names. Inner apps then reach the
# internet with zero proxy config and their internal healthchecks work
# unchanged. Both :80 and :443 tunnel through CONNECT (redsocks http-connect;
# http-relay is CVE-discouraged and mangles responses) — the egress tinyproxy
# is configured with ConnectPort 80 + 443 to match.
setup_inner_transparent_egress() {
  if [ -z "${TALE_EGRESS_IP}" ]; then
    echo "[entrypoint] WARN: no egress proxy IP resolved; nested containers will have no internet egress" >&2
    return 0
  fi
  # A previous (proxy-injection era) session may have left a docker client config
  # that sets HTTP(S)_PROXY on every inner container, persisted in the workspace;
  # that hijacks inner localhost/sibling traffic (busybox ignores no_proxy). With
  # transparent egress there must be no proxy env — drop the stale file.
  rm -f /agent/.runtime/home/.docker/config.json 2>/dev/null || true
  # Session egress starts the shared low-privilege relay before runnerd. Reuse it
  # across engine activations; never launch duplicate relays or flush OUTPUT's chain.
  _launch_session_redsocks
  _ensure_redsocks_chain
  # Apply to every nested container regardless of which inner compose bridge it
  # lands on (all draw from the inner pool); PREROUTING sees the original source
  # before the inner daemon's MASQUERADE rewrites it.
  "$_IPTABLES" -t nat -C PREROUTING -s "${TALE_DIND_INNER_POOL}" -p tcp -j REDSOCKS 2>/dev/null \
    || "$_IPTABLES" -t nat -A PREROUTING -s "${TALE_DIND_INNER_POOL}" -p tcp -j REDSOCKS
  echo "[entrypoint] transparent egress installed (redsocks -> ${TALE_EGRESS_IP}:${TALE_EGRESS_PORT}; nested public TCP tunneled, internal direct, DNS via egress :53)"
}

# ---------------------------------------------------------------------------
# SESSION transparent egress — the session container's OWN processes.
#
# The DinD machinery above only redirects NESTED containers (PREROUTING -s the
# inner pool). The session's own binaries (Node/undici, Go static binaries, raw
# sockets) generate traffic on the OUTPUT chain and reach egress today ONLY if
# they honor the HTTPS_PROXY env — which undici/Go/raw sockets do not. This adds
# an OUTPUT-chain REDIRECT into the SAME redsocks/REDSOCKS chain so any client
# egresses through the proxy transparently, with zero proxy-env awareness.
#
# Capability: installed by PID 1 root at boot, BEFORE the entrypoint setpriv-drops
# to the agent uid — so no user-exec'd process ever holds NET_ADMIN. Gated by the
# spawner (TALE_TRANSPARENT_EGRESS=1, off on gvisor where runsc's netstack makes
# the REDIRECT unreliable). Best-effort: a failure WARNs and continues (proxy-
# aware clients still egress via env), never wedges the session.
# ---------------------------------------------------------------------------

# The destinations transparent egress leaves DIRECT: internal / private /
# link-local. Everything public is tunnelled to redsocks.
_DIRECT_CIDRS='0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16'

# Build the shared nat REDSOCKS chain if it doesn't already exist (the DinD inner
# path may have built it). Same policy as setup_inner_transparent_egress: leave
# internal / private / link-local DIRECT, tunnel everything public to redsocks.
# Idempotent and NON-destructive (never flushes an existing chain).
_ensure_redsocks_chain() {
  if "$_IPTABLES" -t nat -L REDSOCKS >/dev/null 2>&1; then
    return 0
  fi
  "$_IPTABLES" -t nat -N REDSOCKS
  for _cidr in $_DIRECT_CIDRS; do
    "$_IPTABLES" -t nat -A REDSOCKS -d "$_cidr" -j RETURN
  done
  "$_IPTABLES" -t nat -A REDSOCKS -p tcp -j REDIRECT --to-ports 12346
}

# Write the redsocks config for the session path to $1.
_write_redsocks_conf() {
  cat >"$1" <<EOF
base { log_debug = off; log_info = off; log = "stderr"; daemon = off; redirector = iptables; }
redsocks { local_ip = 0.0.0.0; local_port = 12346; ip = ${TALE_EGRESS_IP}; port = ${TALE_EGRESS_PORT}; type = http-connect; }
EOF
}

# Hook the session's own locally-generated TCP (OUTPUT chain) into the redirect.
# OUTPUT has two loop hazards PREROUTING never had — redsocks' own upstream
# CONNECT to the proxy is locally-generated and would re-enter the chain:
#   (1) destination RETURN for the proxy IP — the reliable loop-breaker in every
#       case (covers redsocks running as root on the DinD path too). The existing
#       REDSOCKS RFC1918 RETURNs already cover a private proxy; this makes it
#       explicit for a public proxy too.
#   (2) owner-match RETURN for the redsocks uid — defense-in-depth when redsocks
#       runs as the dedicated uid (session path / k8s sidecar).
# All idempotent (-C guard) so a container restart re-applies cleanly.
_install_session_output_redirect() {
  "$_IPTABLES" -t nat -C REDSOCKS -d "${TALE_EGRESS_IP}" -p tcp -j RETURN 2>/dev/null \
    || "$_IPTABLES" -t nat -I REDSOCKS 1 -d "${TALE_EGRESS_IP}" -p tcp -j RETURN \
    || echo "[entrypoint] WARN: could not add egress-IP RETURN to REDSOCKS chain" >&2
  "$_IPTABLES" -t nat -C OUTPUT -p tcp -m owner --uid-owner "${TALE_REDSOCKS_UID}" -j RETURN 2>/dev/null \
    || "$_IPTABLES" -t nat -A OUTPUT -p tcp -m owner --uid-owner "${TALE_REDSOCKS_UID}" -j RETURN \
    || echo "[entrypoint] WARN: could not add redsocks owner-match RETURN to OUTPUT" >&2
  "$_IPTABLES" -t nat -C OUTPUT -p tcp -j REDSOCKS 2>/dev/null \
    || "$_IPTABLES" -t nat -A OUTPUT -p tcp -j REDSOCKS \
    || echo "[entrypoint] WARN: could not hook OUTPUT into the REDSOCKS chain" >&2
}

# Ensure a default route exists so the kernel will GENERATE connections to public
# IPs — the nat OUTPUT REDIRECT can only intercept a packet that routes. On the
# docker `--internal` network the session netns has NO default route, so
# connect() to a public IP fails with ENETUNREACH before REDIRECT ever runs.
# Point the default at the egress proxy IP (an on-link next-hop); REDIRECT
# rewrites the dst to redsocks before the packet leaves, so the egress host never
# actually receives it. Skipped when a default route already exists (e.g. a k8s
# pod's route to the CNI gateway) — REDIRECT works as-is there.
_ensure_default_route() {
  [ -n "${TALE_EGRESS_IP}" ] || return 0
  if "$_IP" route show default 2>/dev/null | grep -q .; then
    return 0
  fi
  if "$_IP" route add default via "${TALE_EGRESS_IP}" 2>/dev/null; then
    echo "[entrypoint] added default route via ${TALE_EGRESS_IP} (enables transparent-egress REDIRECT for public IPs)"
  else
    echo "[entrypoint] WARN: could not add default route via ${TALE_EGRESS_IP}; transparent egress to public IPs may fail (ENETUNREACH)" >&2
  fi
}

# External DNS for the session. Transparent IP-redirect needs the CLIENT to
# resolve hostnames to IPs locally (redsocks tunnels by the resolved IP), but on
# the docker `--internal` network Docker's embedded resolver (127.0.0.11) can't
# reach its upstream ExtServers (8.8.8.8 …) — external lookups time out. The
# egress sidecar's dnsmasq CAN resolve external names. DNAT the embedded
# resolver's FORWARDED queries (anything to :53 that isn't the embedded resolver
# itself) to the egress dnsmasq, so: Docker service names (sandbox-llm-gateway, convex) are
# still answered LOCALLY by 127.0.0.11 with their correct on-network IPs, while
# only external names get forwarded to the egress resolver. Gated on 127.0.0.11
# being the resolver — on k8s (kube-dns) external DNS already works and DNAT'ing
# it would break resolution, so this is a no-op there.
_install_session_dns_dnat() {
  grep -q 'nameserver 127.0.0.11' "$_RESOLV_CONF" 2>/dev/null || return 0
  for _proto in udp tcp; do
    "$_IPTABLES" -t nat -C OUTPUT -p "$_proto" --dport 53 ! -d 127.0.0.11 -j DNAT --to-destination "${TALE_EGRESS_IP}:53" 2>/dev/null \
      || "$_IPTABLES" -t nat -A OUTPUT -p "$_proto" --dport 53 ! -d 127.0.0.11 -j DNAT --to-destination "${TALE_EGRESS_IP}:53" \
      || echo "[entrypoint] WARN: could not DNAT ${_proto}/53 to the egress resolver; external DNS may fail" >&2
  done
}

# The session's whole nat setup — the REDSOCKS chain, the OUTPUT hooks and the
# DNS DNAT — as iptables-restore input, in exactly the order the per-rule path
# below leaves it: the proxy's RETURN first in REDSOCKS (it inserts that one
# at the top), then OUTPUT's owner RETURN, its REDSOCKS jump and the DNAT.
_session_nat_rules() {
  echo '*nat'
  echo ':REDSOCKS - [0:0]'
  echo "-A REDSOCKS -d ${TALE_EGRESS_IP} -p tcp -j RETURN"
  for _cidr in $_DIRECT_CIDRS; do
    echo "-A REDSOCKS -d ${_cidr} -j RETURN"
  done
  echo '-A REDSOCKS -p tcp -j REDIRECT --to-ports 12346'
  echo "-A OUTPUT -p tcp -m owner --uid-owner ${TALE_REDSOCKS_UID} -j RETURN"
  echo '-A OUTPUT -p tcp -j REDSOCKS'
  if grep -q 'nameserver 127.0.0.11' "$_RESOLV_CONF" 2>/dev/null; then
    for _proto in udp tcp; do
      echo "-A OUTPUT -p ${_proto} --dport 53 ! -d 127.0.0.11 -j DNAT --to-destination ${TALE_EGRESS_IP}:53"
    done
  fi
  echo 'COMMIT'
}

# A fresh network namespace (no REDSOCKS chain yet) gets the session's nat
# setup in one `iptables-restore --noflush` transaction: two processes instead
# of about twenty `iptables` calls on every session boot. A restore commits the
# table whole or not at all, so a refusal leaves nothing half-installed, and
# the caller then takes the per-rule path. A chain that exists already (an
# earlier pass, or a container restart that kept its Pod's namespace) is the
# per-rule path's too: it checks each rule and adds only what is missing.
_install_session_nat_batch() {
  "$_IPTABLES" -t nat -S REDSOCKS >/dev/null 2>&1 && return 1
  [ -x "$_IPTABLES_RESTORE" ] || return 1
  if _session_nat_rules | "$_IPTABLES_RESTORE" --noflush; then
    return 0
  fi
  echo "[entrypoint] WARN: iptables-restore refused the session's nat rules; installing them one by one" >&2
  return 1
}

# Launch redsocks as the dedicated low-priv uid (for the owner-match), unless it
# is already running from session setup or a prior engine activation. Background;
# diagnostics go to the container logger, which owns rotation, instead of
# growing a file in the session's temporary filesystem.
_launch_session_redsocks() {
  [ "${TALE_REDSOCKS_STARTED:-}" = "1" ] && return 0
  _write_redsocks_conf "${TALE_REDSOCKS_CONF}"
  # The OUTPUT redirect sends every public connection of the session to
  # redsocks, so a redsocks that died left the session without transparent
  # egress until the container was recreated. It is kept running: the loop
  # restarts it with a growing delay (back to 1 s after a minute's good run),
  # and runs as the redsocks uid itself, so no root process stays behind. It
  # does not keep runnerd's token pipe (fd 9, see the daemon dispatch) open.
  setpriv --reuid "${TALE_REDSOCKS_UID}" --regid "${TALE_REDSOCKS_UID}" --init-groups -- \
    /bin/sh -c "${_REDSOCKS_SUPERVISOR}" redsocks-supervisor "${_REDSOCKS}" "${TALE_REDSOCKS_CONF}" >&2 9<&- &
  TALE_REDSOCKS_STARTED=1
}

# The redsocks restart loop _launch_session_redsocks runs: $1 the binary, $2
# its config. Ends with the container (tini signals the whole group).
_REDSOCKS_SUPERVISOR='delay=1
while :; do
  started=$(date +%s)
  "$1" -c "$2"
  status=$?
  [ $(( $(date +%s) - started )) -ge 60 ] && delay=1
  echo "[redsocks] exited with status $status; restarting in ${delay}s" >&2
  sleep "$delay"
  [ "$delay" -lt 30 ] && delay=$((delay * 2))
done'

# Install transparent egress for the session's own processes (docker path). Runs
# as root in the daemon dispatch BEFORE the setpriv drop. Idempotent; safe to call
# on a DinD session after setup_inner_transparent_egress (it reuses the chain +
# redsocks and only adds the OUTPUT hook).
setup_session_transparent_egress() {
  resolve_egress_endpoint
  if [ -z "${TALE_EGRESS_IP}" ]; then
    echo "[entrypoint] WARN: no egress proxy IP resolved; session transparent egress disabled (proxy-aware clients still use HTTPS_PROXY)" >&2
    return 0
  fi
  # Best-effort: never let an iptables/redsocks hiccup abort session boot.
  set +e
  if ! _install_session_nat_batch; then
    _ensure_redsocks_chain
    _install_session_output_redirect
    _install_session_dns_dnat
  fi
  _ensure_default_route
  _launch_session_redsocks
  set -e
  echo "[entrypoint] session transparent egress installed (OUTPUT -> redsocks -> ${TALE_EGRESS_IP}:${TALE_EGRESS_PORT}; public TCP tunneled, internal direct)"
}

# Block inner containers from the cloud metadata endpoint (IMDS) + link-local —
# never legitimate; cheap defense-in-depth. Installed in DOCKER-USER, which
# Docker evaluates BEFORE its own per-bridge ACCEPT rules, so it actually takes
# effect (a plain FORWARD append is shadowed by Docker's rules and does nothing).
# Must run AFTER dockerd starts (dockerd creates the DOCKER-USER chain). Egress
# is otherwise OPEN: inner containers reach the internet through the egress proxy
# (transparently, see setup_inner_transparent_egress). Broader internal lockdown
# (RFC1918 / cross-tenant) is a follow-up tied to an egress allowlist.
# Best-effort: IMDS is already unreachable via the --internal network, so a
# failure here is not fatal.
apply_inner_egress_fence() {
  "$_IPTABLES" -C DOCKER-USER -d 169.254.0.0/16 -j REJECT --reject-with icmp-host-prohibited 2>/dev/null ||
  "$_IPTABLES" -I DOCKER-USER -d 169.254.0.0/16 -j REJECT \
    --reject-with icmp-host-prohibited 2>/dev/null ||
    echo "[entrypoint] WARN: could not install inner IMDS egress fence (non-fatal; --internal already blocks it)" >&2
  if [ -x "$_IP6TABLES" ]; then
    for _c6 in fe80::/10 ::ffff:169.254.0.0/112; do
      "$_IP6TABLES" -C DOCKER-USER -d "$_c6" -j REJECT 2>/dev/null ||
        "$_IP6TABLES" -I DOCKER-USER -d "$_c6" -j REJECT 2>/dev/null || true
    done
  fi
}

# cgroup v2 nesting. Without this, dockerd + PID 1 sit in the unified cgroup
# *root*; cgroup v2's "no internal processes" rule then forces the subtree into
# THREADED mode as soon as dockerd adds child cgroups, and threaded cgroups
# reject *domain* controllers (memory, io). The result: any inner container
# started with a memory/pids limit dies with
#   "cannot enter cgroupv2 \"/sys/fs/cgroup/docker\" with domain controllers
#    -- it is in threaded mode"
# which silently breaks `docker compose up` for the very common case of services
# that set mem_limit/pids_limit. Mirror what the official docker:dind entrypoint
# does: move every process out of the cgroup root into a leaf so the root can
# become an inner node, then delegate the available controllers into the root's
# subtree. MUST run before dockerd so the /docker tree it creates is a domain
# cgroup with memory/pids available. Best-effort: a failure only costs us the
# pre-nesting behaviour, so warn rather than abort.
setup_cgroup_nesting() {
  _cg=/sys/fs/cgroup
  # cgroup v1 (no unified controllers file) or already delegated → nothing to do.
  [ -f "$_cg/cgroup.controllers" ] || return 0
  grep -qw memory "$_cg/cgroup.subtree_control" 2>/dev/null && return 0
  mkdir -p "$_cg/init" 2>/dev/null || true
  # Relocate every process (including this shell / PID 1) into the leaf; the root
  # must be process-free before it can carry subtree_control.
  while read -r _pid; do
    echo "$_pid" >"$_cg/init/cgroup.procs" 2>/dev/null || true
  done <"$_cg/cgroup.procs"
  # Delegate controllers one at a time so an un-enableable one (e.g. cpuset)
  # doesn't block the critical memory/pids delegation.
  for _ctl in cpu io memory pids cpuset hugetlb; do
    grep -qw "$_ctl" "$_cg/cgroup.controllers" 2>/dev/null &&
      echo "+$_ctl" >"$_cg/cgroup.subtree_control" 2>/dev/null || true
  done
  grep -qw memory "$_cg/cgroup.subtree_control" 2>/dev/null ||
    echo "[entrypoint] WARN: could not delegate the cgroup memory controller; inner containers with mem_limit/pids_limit may fail to start (cgroupv2 threaded mode)" >&2
}

# Bound the whole readiness wait, including a hung Docker client. Counted
# sleeps alone never bounded `docker info`. The immutable Python interpreter
# also keeps workspace modules and Docker contexts out of this root probe.
wait_inner_dockerd() {
  /usr/local/bin/python3 -I - "${TALE_DOCKERD_PID}" "${_DOCKER}" "${1:-30}" "${2:-/var/run/docker.sock}" <<'PY'
import os
import signal
import subprocess
import sys
import tempfile
import time

pid, docker, budget = int(sys.argv[1]), sys.argv[2], float(sys.argv[3])
socket = sys.argv[4]
deadline = time.monotonic() + budget
env = {k: v for k, v in os.environ.items()
       if k not in ('DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH')}
with tempfile.TemporaryDirectory(prefix="tale-docker-probe-", dir="/tmp") as config:
    env["DOCKER_CONFIG"] = config
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            sys.exit('[entrypoint] FATAL: inner dockerd exited during startup; see container logs')
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        try:
            probe = subprocess.Popen(
                [docker, '--host=unix://' + socket, 'info'],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, env=env, start_new_session=True,
            )
            if probe.wait(timeout=min(1, remaining)) == 0:
                sys.exit(0)
        except subprocess.TimeoutExpired:
            # A probe can spawn children that retain its pipes or survive
            # killing only the Docker client. Reap its whole private group.
            try:
                os.killpg(probe.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            probe.wait()
        time.sleep(max(0, min(0.5, deadline - time.monotonic())))
sys.exit('inner dockerd readiness deadline exceeded')
PY
}

# A registry mirror is one lowercase `host:port`, nothing dockerd could read as
# another flag or a second address.
_valid_registry_mirror() {
  case "$1" in
    *[!a-z0-9.:-]* | *:*:*) return 1 ;;
  esac
  _mirror_host="${1%:*}"
  _mirror_port="${1##*:}"
  [ "${_mirror_host}" != "$1" ] || return 1
  case "${_mirror_host}" in
    '' | [!a-z0-9]*) return 1 ;;
  esac
  case "${_mirror_port}" in
    '' | *[!0-9]* | ??????*) return 1 ;;
  esac
  [ "${#_mirror_host}" -le 128 ]
}

# Start an inner dockerd and block until it's ready. Fails closed (exit 1) on
# any of: fence install failure, a non-remapped userns on the sysbox tier
# (would mean container-root == host-root), dockerd dying, or a readiness
# timeout — so a broken DinD session never silently serves with a dead/unsafe
# daemon. dockerd inherits HTTP(S)_PROXY/NO_PROXY from the container env so
# image pulls traverse the egress proxy.
start_inner_dockerd() {
  # Sysbox must remap the userns (container-root -> unprivileged host subuid).
  # If it didn't, we'd be granting a daemon real host-root; refuse. Kata is
  # VM-isolated, so an identity map there is expected and fine.
  if [ "${TALE_RUNTIME_TIER:-}" = "sysbox" ]; then
    _host0="$(awk 'NR==1{print $2}' /proc/self/uid_map 2>/dev/null || echo 0)"
    if [ "${_host0:-0}" = "0" ]; then
      echo "[entrypoint] FATAL: sysbox tier but container-root maps to host-root (uid_map: $(cat /proc/self/uid_map 2>/dev/null)); not a remapped userns — refusing dockerd" >&2
      exit 1
    fi
  fi

  # The outer boot selects once before Docker adds any routes. Reuse that
  # trusted selection for every activation so retained bridges never shift it.
  [ -n "${TALE_DIND_INNER_POOL}" ] || select_inner_docker_pool

  # Prepare cgroup v2 delegation BEFORE dockerd, so the /docker cgroup tree it
  # creates is a domain cgroup that can carry memory/pids limits.
  setup_cgroup_nesting

  mkdir -p /var/lib/docker /var/log

  # Resolve the egress proxy/DNS endpoint, then point the inner daemon's default
  # DNS at the egress dnsmasq so nested containers resolve external names (the
  # inner embedded DNS forwards external queries here; sibling names stay local).
  resolve_egress_endpoint
  _dns_flags=""
  [ -n "${TALE_EGRESS_IP}" ] && _dns_flags="--dns=${TALE_EGRESS_IP}"

  # With the organization's build network, docker.io pulls go through its
  # pull-through cache, the registry mirror its BuildKit daemon already uses:
  # a `docker pull` or `compose pull` reuses layers another session fetched
  # instead of crossing the egress proxy to Docker Hub again, and dockerd
  # falls back to Docker Hub when the mirror does not answer. The mirror
  # speaks plain HTTP on that private network, so it is named insecure and
  # kept out of the proxy. Reached only from an `internal-dockerd` child, so
  # the widened NO_PROXY never leaves this engine's process.
  _mirror_flags=""
  if [ -n "${TALE_BUILDKITD_ENDPOINT:-}" ] && [ -n "${TALE_DOCKER_HUB_MIRROR:-}" ]; then
    if _valid_registry_mirror "${TALE_DOCKER_HUB_MIRROR}"; then
      _mirror_flags="--registry-mirror=http://${TALE_DOCKER_HUB_MIRROR} --insecure-registry=${TALE_DOCKER_HUB_MIRROR}"
      _no_proxy="${NO_PROXY:-${no_proxy:-}}"
      NO_PROXY="${_no_proxy:+${_no_proxy},}${TALE_DOCKER_HUB_MIRROR%:*}"
      no_proxy="${NO_PROXY}"
      export NO_PROXY no_proxy
    else
      echo "[entrypoint] WARN: ignoring a malformed TALE_DOCKER_HUB_MIRROR; docker.io pulls go to Docker Hub" >&2
    fi
  fi

  # dockerd (and the iptables/modprobe it shells out to) need /usr/sbin on PATH,
  # which the image ENV drops. Scope the widened PATH to dockerd only — runnerd
  # is exec'd later with the unmodified (sbin-free) agent PATH.
  # Nested containers otherwise inherit Docker's unrotated json-file default,
  # independently of the outer session's cap. Apply that same cap here; daemon
  # diagnostics themselves inherit the outer logger instead of a growing file.
  # shellcheck disable=SC2086 # _dns_flags and _mirror_flags must word-split: empty, or their flags
  PATH="/usr/sbin:/sbin:${PATH}" "${_DOCKERD}" \
    --host="unix://${1:-/var/run/docker.sock}" \
    --data-root=/var/lib/docker \
    --bip="${TALE_DIND_INNER_BIP}" \
    --default-address-pool "base=${TALE_DIND_INNER_POOL},size=24" \
    --storage-driver=overlay2 \
    --log-driver=json-file \
    --log-opt=max-size=10m \
    --log-opt=max-file=1 \
    --log-opt=compress=false \
    ${_dns_flags} \
    ${_mirror_flags} \
    >&2 &
  TALE_DOCKERD_PID=$!

  if wait_inner_dockerd 30 "${1:-/var/run/docker.sock}"; then
    # DOCKER-USER exists now that dockerd is up — install the IMDS fence and
    # the transparent-egress redirect (both need the daemon's chains/bridge).
    apply_inner_egress_fence
    protect_shared_cache_network
    setup_inner_transparent_egress
    echo "[entrypoint] inner dockerd ready (tier=${TALE_RUNTIME_TIER:-?}, pid=${TALE_DOCKERD_PID})"
    return 0
  fi
  echo "[entrypoint] FATAL: inner dockerd not ready within 30s; see container logs" >&2
  exit 1
}

# A cache-enabled session joins the shared control network and its org's
# private build network. dockerd enables IP forwarding, so deny unsolicited
# traffic entering any outer eth interface before it can route to the other
# network. Established replies to nested containers remain allowed by Docker's
# existing rules. The guard is required even when development egress filtering
# is disabled; an unguarded dual-homed session must never start runnerd.
# Docker can insert its forwarding hooks ahead of a pre-boot guard. Keep our
# rule first, then remove any older duplicate by descending rule number. Insert
# before deleting so the namespace is never left without the guard.
_ensure_outer_forward_guard() {
  _guard_tool="$1"
  _guard_rules="$("$_guard_tool" -S FORWARD)" || return 1
  _guard_first="$(printf '%s\n' "$_guard_rules" | awk '$1 == "-A" { print; exit }')"
  case "$_guard_first" in
    '-A FORWARD -i eth+ -m conntrack ! --ctstate RELATED,ESTABLISHED -j DROP'|'-A FORWARD -i eth+ -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP') ;;
    *) "$_guard_tool" -I FORWARD 1 -i eth+ -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP || return 1 ;;
  esac
  _guard_rules="$("$_guard_tool" -S FORWARD)" || return 1
  _guard_duplicates="$(printf '%s\n' "$_guard_rules" | awk '
    $1 == "-A" { n++ }
    /^-A FORWARD -i eth\+ -m conntrack ! --ctstate (RELATED,ESTABLISHED|ESTABLISHED,RELATED) -j DROP$/ && n > 1 { indexes[++count] = n }
    END { for (i = count; i > 0; i--) print indexes[i] }
  ')"
  for _guard_index in $_guard_duplicates; do
    "$_guard_tool" -D FORWARD "$_guard_index" || return 1
  done
}

protect_shared_cache_network() {
  [ -n "${TALE_BUILDKITD_ENDPOINT:-}" ] || return 0
  if ! _ensure_outer_forward_guard "$_IPTABLES"; then
    echo "[entrypoint] FATAL: IPv4 build-cache network guard unavailable" >&2
    exit 1
  fi
  if "${_IP6TABLES}" -L FORWARD >/dev/null 2>&1; then
    if ! _ensure_outer_forward_guard "$_IP6TABLES"; then
      echo "[entrypoint] FATAL: IPv6 build-cache network guard unavailable" >&2
      exit 1
    fi
  elif [ -d /proc/sys/net/ipv6 ]; then
    # Some IPv4-only Pod namespaces retain IPv6 loopback/link-local addresses.
    # With the already-granted NET_ADMIN, disable IPv6 if the namespace permits
    # it; do not add unsafe Pod sysctls or weaken the guard on read-only /proc.
    for _ipv6_setting in /proc/sys/net/ipv6/conf/default/disable_ipv6 /proc/sys/net/ipv6/conf/*/disable_ipv6; do
      if [ "$(cat "$_ipv6_setting" 2>/dev/null)" != "1" ]; then
        (printf '1\n' > "$_ipv6_setting") 2>/dev/null || true
      fi
    done
    # conf/all alone is not proof: a per-interface override may re-enable IPv6.
    # Check defaults (including future network attachments) and every interface.
    for _ipv6_setting in /proc/sys/net/ipv6/conf/default/disable_ipv6 /proc/sys/net/ipv6/conf/*/disable_ipv6; do
      if [ "$(cat "$_ipv6_setting" 2>/dev/null)" != "1" ]; then
        echo "[entrypoint] FATAL: IPv6 build-cache isolation cannot be verified; enable IPv6 netfilter or disable IPv6 for default and every interface in this container network namespace" >&2
        exit 1
      fi
    done
  fi
}

# Wire the session to the shared buildkitd (set by the spawner via
# TALE_BUILDKITD_ENDPOINT when SANDBOX_DOCKER_BUILD_CACHE is on). Creates a
# remote buildx builder pointing at it and exports BUILDX_BUILDER, so the agent's
# `docker build` / `docker buildx build` / `docker compose up --build` run on the
# shared daemon and reuse its cross-session cache — with NO per-build flags.
#
# MUST run as the agent uid (10001) with the agent HOME so runnerd's execs (also
# uid 10001, same HOME) see the builder definition; root-owned buildx state would
# be invisible to them. The definition lives under the persistent workspace
# (~/.docker/buildx/instances/<name>), so it survives resume: when the agent uid
# already owns it, boot selects it without starting the Docker CLI at all
# (every `docker buildx` call starts the CLI and its buildx plugin, two Go
# binaries, while runnerd waits to start). Otherwise `inspect` adopts a
# definition the file check could not see, and `create` registers a new one.
#
# Best-effort: any failure just leaves the agent on the inner dockerd's local
# builder (cold cache), never blocks the session. The remote `create` only
# registers an endpoint (it does not connect), so it can't hang on a slow daemon.
setup_shared_buildx_builder() {
  [ -n "${TALE_BUILDKITD_ENDPOINT:-}" ] || return 0
  # Workspace HOME can still contain the retired global `tale-shared` builder.
  # Select a builder keyed by the full validated endpoint; never adopt that
  # legacy definition, and explicitly fall back to the local daemon on failure.
  export BUILDX_BUILDER=default
  # Called as part of an || list, so `set -e` does not apply inside: no step
  # of the setup can abort the session's boot.
  _select_shared_buildx_builder ||
    echo "[entrypoint] WARN: could not set up shared buildx builder (${TALE_BUILDKITD_ENDPOINT}); using the inner dockerd builder (cold cache)" >&2
}

# "tale-build-" and the first 24 hex digits of the endpoint's SHA-256: the
# name earlier runtimes derived with node, so existing workspaces keep their
# builder. Fails on a missing or malformed digest instead of naming a builder.
_shared_buildx_builder_name() {
  _digest=$(printf '%s' "$1" | sha256sum | cut -c1-24) || return 1
  case "${_digest}" in
    '' | *[!0-9a-f]*) return 1 ;;
  esac
  [ "${#_digest}" -eq 24 ] || return 1
  printf 'tale-build-%s\n' "${_digest}"
}

_select_shared_buildx_builder() {
  _builder=$(_shared_buildx_builder_name "${TALE_BUILDKITD_ENDPOINT}") || return 1
  _bk() {
    /usr/bin/setpriv --reuid 10001 --regid 10001 --init-groups -- \
      /usr/bin/env HOME=/agent/.runtime/home /usr/bin/docker buildx "$@"
  }
  # Where buildx keeps the definition for the agent's environment.
  _bk_instance="${BUILDX_CONFIG:-${DOCKER_CONFIG:-/agent/.runtime/home/.docker}/buildx}/instances/${_builder}"
  # A definition the agent owns that names this endpoint is reused as is; an
  # empty or edited one goes through buildx, which rejects a broken builder.
  if /usr/bin/setpriv --reuid 10001 --regid 10001 --init-groups -- \
    /bin/sh -c '[ -f "$1" ] && [ -O "$1" ] && [ -s "$1" ] && grep -qF -- "$2" "$1"' \
    sh "${_bk_instance}" "${TALE_BUILDKITD_ENDPOINT}"; then
    :
  elif _bk inspect "${_builder}" >/dev/null 2>&1; then
    :
  elif ! _bk create --name "${_builder}" --driver remote "${TALE_BUILDKITD_ENDPOINT}" \
    >/var/log/buildx-create.log 2>&1; then
    tail -n 3 /var/log/buildx-create.log >&2 2>/dev/null || true
    return 1
  fi
  export BUILDX_BUILDER="${_builder}"
  echo "[entrypoint] shared build cache enabled: BUILDX_BUILDER=${BUILDX_BUILDER} -> ${TALE_BUILDKITD_ENDPOINT}"
}

# ---------------------------------------------------------------------------
# Exec temp left by an earlier incarnation. No exec is live at a container
# (re)start, so whatever the runtime root's `tmp` holds is garbage, and it can
# be large (runnerd's replay spool, pip and npm staging). Deleting it before
# runnerd started held the session's readiness for as long as the delete
# took, so it is renamed aside (one directory entry, whatever the tree holds)
# and deleted in the background once runnerd is on its way. Both steps run as
# the profile uid ($DROP): the workspace is the agent's to write, and a root
# delete through a planted symbolic link could reach anything. `mv` renames a
# symbolic link itself, never what it names, and the aside name is one that
# does not exist yet, so the tree is never moved INTO an older leftover.
# $1 is the runtime root (/agent/.runtime); the tests pass their own.
# ---------------------------------------------------------------------------
set_aside_exec_temp() {
  _rt="${1:-/agent/.runtime}"
  [ -e "$_rt/tmp" ] || [ -L "$_rt/tmp" ] || return 0
  _aside="$_rt/tmp.old.$$"
  while [ -e "$_aside" ] || [ -L "$_aside" ]; do _aside="$_aside.x"; done
  # A rename that cannot happen falls back to the delete in place, and a tree
  # neither can clear (an entry the profile uid may not remove) is left for
  # the execs to use as it is: never a reason to fail the boot, which would
  # fail every later start of the session too.
  if ! { $DROP mv "$_rt/tmp" "$_aside" 2>/dev/null || $DROP rm -rf "$_rt/tmp"; }; then
    echo "[entrypoint] WARN: could not clear the previous exec temp at $_rt/tmp; this session uses it as it is" >&2
  fi
}

# Delete every aside tree in the background, at the lowest CPU and I/O
# priority (`ionice -t` runs the delete even where the class cannot be set),
# after a head start for runnerd ($2 seconds, 2 by default). A delete that a
# stop cuts short is finished by the next start.
purge_old_exec_temp() {
  _rt="${1:-/agent/.runtime}"
  _delay="${2:-2}"
  _idle=""
  command -v ionice >/dev/null 2>&1 && _idle="ionice -c 3 -t"
  # Word splitting of $DROP and $_idle is intended. The job does not keep
  # runnerd's token pipe (fd 9, see the daemon dispatch) open.
  (
    sleep "$_delay"
    $DROP nice -n 19 $_idle rm -rf "$_rt"/tmp.old.*
  ) >/dev/null 2>&1 9<&- &
}

# ---------------------------------------------------------------------------
# What must not stay of Turborepo's results ($1, one directory for each pair of
# Node and Bun), in the background like the old exec temp: those an image with
# another Node or Bun left beside it, and all of them when they are far over
# their limit ($2, in MB). Turborepo keeps to TURBO_CACHE_MAX_SIZE and
# TURBO_CACHE_MAX_AGE since 2.9.1; an older one, which the project an agent
# works on may pin, writes without end, and more than twice the size is such a
# one's doing.
# ---------------------------------------------------------------------------
tidy_turbo_cache() {
  (
    sleep "${3:-2}"
    $DROP nice -n 19 find "${1%/*}" -mindepth 1 -maxdepth 1 ! -name "${1##*/}" -exec rm -rf {} +
    _used="$($DROP du -sk "$1" | cut -f1)"
    [ "${_used:-0}" -gt $(($2 * 2048)) ] && $DROP nice -n 19 find "$1" -mindepth 1 -delete
  ) >/dev/null 2>&1 9<&- &
}

# ---------------------------------------------------------------------------
# The node's package registry caches (the Incus backend). The spawner names a
# cache by an IPv4 literal in TALE_REGISTRY_CACHE_NPM and
# TALE_REGISTRY_CACHE_PYPI (both unset everywhere else, and then nothing here
# has an effect), and this writes the files the package managers read from the
# session's home, before runnerd starts: ~/.npmrc and ~/.bunfig.toml for npm and
# bun, ~/.config/pip/pip.conf and ~/.config/uv/uv.toml for pip and uv. A cache
# answers plain HTTP, so pip is told to trust its host and uv to allow it.
#
# The home is on the workspace and outlives the instance, so every start
# settles it again: a file this wrote (its first line is the marker) is
# rewritten, and removed when its cache is no longer named, so a resumed
# workspace never keeps the address of a cache that was switched off. A file
# without the marker is the session owner's own and is never touched. The files
# are written as the profile uid ($DROP), through a temporary name and a
# rename, which replaces a planted symbolic link and never follows it. Never
# fatal: a file that cannot be written is a warning, and the session installs
# as it would without the cache. $1 is the home, /agent/.runtime/home unless
# given; the tests run the whole entrypoint with /agent moved under a
# temporary directory.
# ---------------------------------------------------------------------------
_REGISTRY_CACHE_SCRIPT='home=$1
npm=$2
pypi=$3
mark="# Written by the Tale sandbox from the registry caches of this node. Delete this line to keep the file as it is."
nl="
"
ours() { [ -f "$1" ] && [ "$(head -n 1 "$1" 2>/dev/null)" = "$mark" ]; }
# An http URL of characters that mean the same in an .npmrc, an ini file, a
# TOML string and a shell word.
sound() {
  case "$1" in
    http://*) case "$1" in *[!A-Za-z0-9._~+/%:-]*) return 1 ;; esac ;;
    *) return 1 ;;
  esac
}
put() {
  file=$1
  body=$2
  if [ -z "$body" ]; then
    if ours "$file" && ! rm -f "$file"; then
      echo "[entrypoint] WARN: could not remove $file, which names a registry cache that is no longer set" >&2
    fi
    return 0
  fi
  if { [ -e "$file" ] || [ -L "$file" ]; } && ! ours "$file"; then
    return 0
  fi
  dir=$(dirname "$file")
  tmp=
  if mkdir -p "$dir" && tmp=$(mktemp "$dir/.registry-cache.XXXXXX") &&
    printf "%s\n%s\n" "$mark" "$body" >"$tmp" && chmod 644 "$tmp" &&
    mv -f "$tmp" "$file"; then
    return 0
  fi
  [ -z "$tmp" ] || rm -f "$tmp"
  echo "[entrypoint] WARN: could not write $file; this session keeps its package manager defaults" >&2
}
for value in "$npm" "$pypi"; do
  [ -z "$value" ] || sound "$value" || {
    echo "[entrypoint] WARN: ignoring a registry cache that is not a plain http URL: $value" >&2
    [ "$value" != "$npm" ] || npm=
    [ "$value" != "$pypi" ] || pypi=
  }
done
npmrc=
bunfig=
pipconf=
uvtoml=
if [ -n "$npm" ]; then
  npmrc="registry=$npm"
  bunfig="[install]${nl}registry = \"$npm\""
fi
if [ -n "$pypi" ]; then
  hostport=${pypi#http://}
  hostport=${hostport%%/*}
  pipconf="[global]${nl}index-url = $pypi${nl}trusted-host = $hostport"
  uvtoml="allow-insecure-host = [\"$hostport\"]${nl}${nl}[[index]]${nl}url = \"$pypi\"${nl}default = true"
fi
put "$home/.npmrc" "$npmrc"
put "$home/.bunfig.toml" "$bunfig"
put "$home/.config/pip/pip.conf" "$pipconf"
put "$home/.config/uv/uv.toml" "$uvtoml"'

write_registry_cache_files() {
  _home="${1:-/agent/.runtime/home}"
  # Word splitting of $DROP is intended.
  $DROP /bin/sh -c "$_REGISTRY_CACHE_SCRIPT" registry-cache-files "$_home" \
    "${TALE_REGISTRY_CACHE_NPM:-}" "${TALE_REGISTRY_CACHE_PYPI:-}" ||
    echo "[entrypoint] WARN: could not settle the registry cache files under $_home" >&2
}

# ---------------------------------------------------------------------------
# K8s transparent-egress native sidecar. The session Pod runs a sidecar
# container (an initContainer with restartPolicy: Always — K8s 1.28+) with this
# arg + NET_ADMIN. It installs the OUTPUT REDIRECT into the SHARED pod netns as
# root, then drops to the redsocks uid and runs redsocks in the foreground for
# the pod's lifetime. The `runner` container stays fully hardened and never holds
# NET_ADMIN. On docker this is all done inline in the `daemon` dispatch instead.
# ---------------------------------------------------------------------------
# Invoked only by the root supervisor with an immutable executable/env. The
# private socket remains inaccessible until every fence has been installed.
if [ "$1" = "internal-dockerd" ]; then
  [ "$(id -u)" = "0" ] || exit 65
  _stop_inner_dockerd() {
    if [ -n "${TALE_DOCKERD_PID:-}" ]; then
      kill -TERM "$TALE_DOCKERD_PID" 2>/dev/null || true
      wait "$TALE_DOCKERD_PID" 2>/dev/null || true
    fi
  }
  trap '_stop_inner_dockerd' EXIT
  trap 'exit 0' TERM INT
  TALE_REDSOCKS_STARTED="${TALE_LAZY_REDSOCKS_STARTED:-}"
  TALE_DIND_INNER_POOL="${TALE_LAZY_INNER_POOL:-}"
  TALE_DIND_INNER_BIP="${TALE_LAZY_INNER_BIP:-}"
  start_inner_dockerd /var/run/tale-docker/engine.sock
  printf 'READY\n' >&3
  wait "$TALE_DOCKERD_PID"
  exit $?
fi

if [ "$1" = "egress-sidecar" ]; then
  resolve_egress_endpoint
  if [ -z "${TALE_EGRESS_IP}" ]; then
    echo "[entrypoint] WARN: egress-sidecar could not resolve the egress proxy endpoint; transparent egress disabled (proxy-aware clients still use HTTPS_PROXY). Idling so the runner can still start." >&2
    # Under tini: a bare `sleep` as PID 1 ignores SIGTERM, so every Pod
    # deletion waited out the whole grace period for this idle sidecar.
    exec tini -- sleep infinity
  fi
  # Best-effort install — never crashloop the sidecar (and so block the runner)
  # on an iptables hiccup; proxy-aware clients still egress via the env.
  set +e
  _ensure_redsocks_chain
  _install_session_output_redirect
  _ensure_default_route
  _install_session_dns_dnat
  set -e
  echo "[entrypoint] egress-sidecar: OUTPUT REDIRECT installed (-> redsocks -> ${TALE_EGRESS_IP}:${TALE_EGRESS_PORT})"
  _write_redsocks_conf "${TALE_REDSOCKS_CONF}"
  # redsocks is the sidecar's main process; run it as the dedicated uid (matches
  # the OUTPUT owner-match RETURN) in the foreground.
  exec setpriv --reuid "${TALE_REDSOCKS_UID}" --regid "${TALE_REDSOCKS_UID}" --init-groups -- \
    /usr/sbin/redsocks -c "${TALE_REDSOCKS_CONF}"
fi

# A /dev/shm bigger than the 64 MiB the image's OCI config gives it: Chromium
# (Playwright) crashes on that. Docker and Kubernetes size it on the container
# itself. An Incus project that admits only pool-backed disks cannot, so the
# spawner names the size in TALE_SHM_SIZE and this mounts a tmpfs of it while
# the entrypoint is still root, before anything drops to the session user.
# Never fatal: a session without the room still runs, and says so. Unset (the
# Docker and Kubernetes paths), it does nothing.
mount_session_shm() {
  [ -n "${TALE_SHM_SIZE:-}" ] || return 0
  _shm_number="${TALE_SHM_SIZE%[kKmMgG]}"
  case "$_shm_number" in
    '' | *[!0-9]* | 0*)
      echo "[entrypoint] WARN: TALE_SHM_SIZE='${TALE_SHM_SIZE}' is not a size (such as 512m); /dev/shm keeps the image's size" >&2
      return 0
      ;;
  esac
  if [ "$(id -u)" != 0 ]; then
    echo "[entrypoint] WARN: TALE_SHM_SIZE is set but the entrypoint is not root; /dev/shm keeps the image's size" >&2
    return 0
  fi
  if "$_MOUNT" -t tmpfs -o "size=${TALE_SHM_SIZE},mode=1777,nosuid,nodev,noexec" tmpfs /dev/shm; then
    echo "[entrypoint] /dev/shm is a tmpfs of ${TALE_SHM_SIZE}"
  else
    echo "[entrypoint] WARN: could not mount a ${TALE_SHM_SIZE} tmpfs on /dev/shm; it keeps the image's size" >&2
  fi
}

# ---------------------------------------------------------------------------
# Session daemon dispatch (sessions plan). The spawner launches a long-lived
# session container with a single positional arg `daemon` (see
# session/docker-session-args.ts + the K8s pod spec); any other arg fails
# closed at the tail of this file. PID 1 of a session container is tini,
# exec'd here with runnerd as its only child — on EVERY path (plain,
# transparent-egress, DinD). A long-lived container needs a real init: what an
# exec orphans goes to the exec's subreaper shim (tale-exec-shim), but what a
# shim killed outright leaves, and what the daemons started here orphan,
# reparent to PID 1, and node never wait()s children it did not spawn, so as
# PID 1 it would let them pile up as zombies against pids-limit until fork()
# fails. `tini -g` forwards container-stop SIGTERM to runnerd's
# process group; runnerd passes it on to every live exec (each runs in a
# group of its own) before it exits.
# ---------------------------------------------------------------------------
# runnerd's token never stays in an environment a session process can read. A
# process's /proc/<pid>/environ shows the environment it was started with,
# whatever it unsets later, and every exec runs at runnerd's own uid: one that
# read the token there could call runnerd as the spawner and sign a
# staged-files manifest. So, before anything else runs (and before the wrapper
# below, whose shell lives as long as runnerd), this script runs again with the
# token moved out of the environment onto fd 9, a pipe that runnerd (or the
# Docker supervisor, which hands it on the same way) reads once and closes
# (daemon/src/runnerd-token.ts). runnerd makes itself non-dumpable before it
# reads, so its memory is no more readable than its environment. The jobs left
# in the background below close fd 9; tini, and the wrapper's shell, keep it
# open, but the pipe has no writer left and nothing in it once runnerd has read.
if [ "$1" = "daemon" ] && [ -n "${TALE_RUNNERD_TOKEN:-}" ]; then
  _runnerd_token=$TALE_RUNNERD_TOKEN
  unset TALE_RUNNERD_TOKEN
  export TALE_RUNNERD_TOKEN_FD=9
  # By the shell, not by the file: it needs no execute bit to be run again.
  exec /bin/sh "$0" "$@" 9<<EOF
$_runnerd_token
EOF
fi

# The container ends with runnerd. On Docker and Kubernetes the process this
# script finally execs (tini) is the container's PID 1, so when runnerd goes the
# container goes, and the kernel ends everything else with it. Incus runs a
# command that is not an init system under LXC's lxc-init as PID 1, which keeps
# the container up for as long as ANY process of it lives (it waits until wait()
# says it has no children left: lxc_container_init). An agent's `pkill node`
# ends runnerd, being the same user; the daemons started below (redsocks, the
# inner dockerd) would then keep an instance up that nobody answers for, and a
# pinned session would never be recreated. So, under TALE_END_WITH_RUNNERD=1
# (which the Incus backend sets), the dispatch below runs as a child of this
# shell, and when it ends this shell ends every other process it may signal
# (all of them: its own, or root's), and lxc-init with them. The variable is
# gone from the child's environment, so it reaches neither runnerd nor an exec.
if [ "$1" = "daemon" ] && [ "${TALE_END_WITH_RUNNERD:-}" = "1" ]; then
  _daemon_status=0
  (
    unset TALE_END_WITH_RUNNERD
    # By the shell, not by the file: it needs no execute bit to be run again.
    exec /bin/sh "$0" "$@"
  ) || _daemon_status=$?
  kill -s KILL -- -1 2>/dev/null || true
  exit "$_daemon_status"
fi

if [ "$1" = "daemon" ]; then
  # Both DinD and transparent egress boot the container as root (DinD to run the
  # inner dockerd; transparent egress so the entrypoint can install the iptables
  # OUTPUT REDIRECT). In either case the workspace skeleton + steer cleanup must
  # run AS the agent uid — otherwise the dirs would be root-owned and runnerd
  # couldn't write them. On the plain hardened path the container is already at
  # --user, DROP is empty, and these run directly, exactly as before. DinD always
  # drops to 10001 (the agent profile); transparent egress drops to the profile
  # uid the spawner pinned (agent 10001 / default 65534) via TALE_DROP_UID/GID.
  mount_session_shm

  DROP=""
  if [ "${TALE_DIND:-}" = "1" ]; then
    DROP="setpriv --reuid 10001 --regid 10001 --init-groups --"
  elif [ "${TALE_TRANSPARENT_EGRESS:-}" = "1" ] || [ -n "${TALE_SHM_SIZE:-}" ]; then
    DROP="setpriv --reuid ${TALE_DROP_UID:-10001} --regid ${TALE_DROP_GID:-10001} --init-groups --"
  fi

  # Bootstrap the persistent workspace skeleton. HOME lives here so agent
  # state (~/.claude, ~/.config/opencode, ~/.gitconfig) survives every exec
  # and container restart within the session. Idempotent — the dirs already
  # exist on a container restart against the same workspace volume.
  # Exec temp (TMPDIR below) is wiped like the steer queue: no exec is live at
  # a container (re)start, so anything left there is garbage from a previous
  # incarnation — this keeps the old /tmp lifecycle (temp died with the
  # container) now that the dir persists on the workspace. Set aside and
  # deleted in the background, so a large leftover never delays readiness.
  # Started here, while PATH still names only the image's binaries: the
  # background job keeps this PATH, never the workspace dependency dirs added
  # below, which a root shell must not run from. Tini, as PID 1, reaps it.
  set_aside_exec_temp /agent/.runtime
  purge_old_exec_temp /agent/.runtime
  # Every harness state root a harness.yml points at under HOME must exist
  # before the harness starts: Codex refuses to start when CODEX_HOME names
  # a missing directory ("Error finding codex home", exit 1, stderr only),
  # which every managed Codex run hit until this list carried it
  # (2026-09-26 evaluation, C-08). The image conformance test pins the list
  # to the registry's `env.base` roots.
  $DROP mkdir -p \
    /agent/workspace \
    /agent/uploads \
    /agent/output \
    /agent/.runtime/home \
    /agent/.runtime/home/.codex \
    /agent/.runtime/home/.cache/node-compile-cache \
    /agent/.runtime/home/.cache/turbo \
    /agent/.runtime/tmp \
    /agent/.runtime/deps/python \
    /agent/.runtime/deps/node
  # The package managers' files for the node's registry caches, when the
  # spawner names any (and the removal of ones an earlier start wrote).
  write_registry_cache_files /agent/.runtime/home
  # Stale per-exec steer queues (mid-turn message injection): a container
  # (re)start means no exec is live, so leftover steer/consumed files are
  # garbage from a previous incarnation — drop them. The platform re-queues
  # anything it hadn't reconciled. Queues are per exec, so one that cannot be
  # removed is read by no later exec and must not fail the boot.
  $DROP rm -rf /agent/.runtime/tale/steer ||
    echo "[entrypoint] WARN: could not clear the stale steer queues under /agent/.runtime/tale/steer" >&2
  # Inline pip/npm installs land in the writable, on-PYTHONPATH/NODE_PATH
  # dependency directories shared by executions in this session.
  export HOME=/agent/.runtime/home
  # Exec temp on the workspace (disk-backed on both backends), NOT the /tmp
  # tmpfs: pip stages the ENTIRE resolved package set in $TMPDIR before copying
  # it to PIP_TARGET, and the tmpfs is small AND memory-backed (its pages are
  # charged to the container's memory cgroup) — on the default profile's 128 MB
  # /tmp any install set past ~128 MB died with ENOSPC (e.g. markitdown[pptx]'s
  # 223 MB). /tmp itself stays for small control files such as redsocks.conf.
  export TMPDIR=/agent/.runtime/tmp
  # V8's compile cache for the Node programs the execs run (gemini's bundled
  # CLI, the per-turn node helpers), kept in the persistent HOME and created
  # above at the session uid, so a resume or a later turn reuses compiled code
  # instead of parsing and compiling again. Never under TMPDIR, which every
  # container start wipes. Neither runnerd nor the root Docker supervisor
  # loads it: a process of the session's uid can write that directory, and
  # compiled code planted there would run as runnerd, with its token, at its
  # next start. So it is not NODE_COMPILE_CACHE here; runnerd hands it to each
  # exec under that name (daemon/src/exec-manager.ts).
  unset NODE_COMPILE_CACHE
  export TALE_RUNNER_NODE_COMPILE_CACHE=/agent/.runtime/home/.cache/node-compile-cache
  export PIP_TARGET=/agent/.runtime/deps/python
  export PYTHONPATH=/agent/.runtime/deps/python${PYTHONPATH:+:$PYTHONPATH}
  export PIP_DISABLE_PIP_VERSION_CHECK=1
  export NPM_CONFIG_PREFIX=/agent/.runtime/deps/node
  # Turborepo's task results. Left to itself it keeps them inside the checkout,
  # so an agent that clones again, or cleans up as its run ends, builds and
  # tests everything from nothing the next time. Turbo finds a result by the
  # content it was made from, never by its place or age, so every checkout of
  # the session can share them. They stay in this session: a result another
  # session wrote is a claim, not a check. Nothing else prunes the directory,
  # hence the limits: what is over the size goes oldest first. The size is a
  # tenth of the workspace's disk, at most 2 GB (Kubernetes gives a session 4Gi).
  # Turbo puts neither Node's version nor Bun's into a result's hash, so each
  # pair has a directory of its own: after an image update the old programs'
  # results would answer for the new ones. Asked as the session's user, without
  # the options a session may have set for Node, and never a reason to fail the
  # boot.
  _turbo_node="$($DROP env -u NODE_OPTIONS node --version 2>/dev/null || true)"
  _turbo_bun="$($DROP env -u NODE_OPTIONS bun --version 2>/dev/null || true)"
  export TURBO_CACHE_DIR="/agent/.runtime/home/.cache/turbo/node-$_turbo_node-bun-$_turbo_bun"
  $DROP mkdir -p "$TURBO_CACHE_DIR" ||
    echo "[entrypoint] WARN: could not make $TURBO_CACHE_DIR; Turborepo keeps no results" >&2
  _turbo_mb="$(df -Pk "$TURBO_CACHE_DIR" 2>/dev/null |
    awk 'NR == 2 { mb = int($2 / 10240); print (mb > 2048 ? 2048 : mb < 64 ? 64 : mb) }')"
  export TURBO_CACHE_MAX_SIZE="${_turbo_mb:-512}MB"
  export TURBO_CACHE_MAX_AGE=14d
  tidy_turbo_cache "$TURBO_CACHE_DIR" "${_turbo_mb:-512}"
  # The session prefix comes first, so a package an exec installs wins over
  # the image's baked document-skill libraries, whose directory the
  # Dockerfile's NODE_PATH names.
  export NODE_PATH=/agent/.runtime/deps/node/lib/node_modules${NODE_PATH:+:$NODE_PATH}
  export PATH=/agent/.runtime/deps/python/bin:/agent/.runtime/deps/node/bin:$PATH

  # The image's built-in skills (/opt/agents/skills) are runnerd's: it links
  # them into every harness's skill directory at boot and before each exec
  # (daemon/src/baked-skills.ts).

  # Transparent egress (non-DinD): install the OUTPUT REDIRECT as root BEFORE the
  # runnerd starts, so every client (including headless Chromium)
  # egresses through the proxy. The DinD path installs it after the inner dockerd
  # is up (below), so it's skipped here when DinD.
  if [ "${TALE_TRANSPARENT_EGRESS:-}" = "1" ] && [ "${TALE_DIND:-}" != "1" ]; then
    setup_session_transparent_egress
  fi

  # Docker is a demand-activated capability. Protect the outer networks before
  # runnerd readiness (the spawner can attach an org network immediately after),
  # and prepare session egress without booting the inner engine.
  if [ "${TALE_DIND:-}" = "1" ]; then
    _runner_path="$PATH"
    PATH=/opt/node/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
    export PATH
    select_inner_docker_pool
    export TALE_DIND_INNER_POOL TALE_DIND_INNER_BIP
    protect_shared_cache_network
    [ "${TALE_TRANSPARENT_EGRESS:-}" = "1" ] && setup_session_transparent_egress
    # The inner containers need the same relay even without session REDIRECT.
    resolve_egress_endpoint
    if [ -n "${TALE_EGRESS_IP}" ]; then
      _launch_session_redsocks
      _ensure_redsocks_chain
    fi
    export TALE_REDSOCKS_STARTED
    setup_shared_buildx_builder
    export TALE_RUNNER_NODE_PATH="$NODE_PATH"
    export PATH="$_runner_path"
    # The supervisor is root: workspace Node loaders must never run in it, and
    # neither may compiled code from the agent-writable compile cache.
    exec /usr/bin/env -u NODE_OPTIONS -u NODE_PATH -u NODE_COMPILE_CACHE -u LD_PRELOAD -u LD_LIBRARY_PATH \
      /usr/bin/tini -g -- /opt/node/bin/node /usr/local/lib/tale/lazy-docker.mjs
  fi

  # Non-DinD paths — same reaper. With transparent egress the container booted
  # as root to install the OUTPUT REDIRECT, so setpriv drops to the profile uid
  # for runnerd (tini itself stays root, exactly as on the DinD path: it only
  # reaps and forwards signals). Without transparent egress the container is
  # already at its --user, so tini runs unprivileged too. On every path node
  # runs runnerd with --disable-sigusr1: a process of runnerd's uid may signal
  # it, and SIGUSR1 would otherwise open its inspector, and code run there
  # reads the token.
  if [ "${TALE_TRANSPARENT_EGRESS:-}" = "1" ] || [ -n "${TALE_SHM_SIZE:-}" ]; then
    exec tini -g -- \
      setpriv --reuid "${TALE_DROP_UID:-10001}" --regid "${TALE_DROP_GID:-10001}" --init-groups -- \
      node --disable-sigusr1 /usr/local/lib/tale/runnerd.mjs
  fi
  exec tini -g -- node --disable-sigusr1 /usr/local/lib/tale/runnerd.mjs
fi

# ---------------------------------------------------------------------------
# Fail closed. Every sandbox run is a session (`daemon`) or its K8s egress
# sidecar; the former per-call language lane (python/node/bash/polyglot with a
# packages.json + entry path) has no producer any more and is gone. Falling
# through to an install/run of whatever argv arrived would be a dead end at
# best and a foothold at worst.
# ---------------------------------------------------------------------------
echo "sandbox-runtime: unknown dispatch arg: ${1:-<none>} (expected 'daemon' or 'egress-sidecar')" >&2
exit 65
