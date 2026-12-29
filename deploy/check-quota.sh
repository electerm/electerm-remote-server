#!/bin/bash
# Run from deploy/ under sudo unshare -n. Never use a production namespace.
set -eu
test "$(readlink /proc/self/ns/net)" != "$(readlink /proc/1/ns/net)"
ip link set lo up
export STATE_DIRECTORY=$(mktemp -d)
export RUNTIME_DIRECTORY=$STATE_DIRECTORY MAX_DAILY_GB=20 EGRESS_DEVICE=lo SERVICE_UID=65534 SIGNAL_PORT=23457
trap '[[ -n "${pid:-}" ]] && kill "$pid" 2>/dev/null || true; rm -f "$STATE_DIRECTORY/"*.json; rmdir "$STATE_DIRECTORY"' EXIT
python3 -B - <<'PY'
import quota
quota.install("d20010101", 1234)
print(quota.read_quota())
PY
python3 -B quota.py &
pid=$!
sleep 1
python3 -B - <<'PY'
import quota
q = quota.read_quota()
assert q['used'] == 0 and q['bytes'] == 20_000_000_000
quota.install(q['name'], q['bytes'] - 150)
PY
setpriv --reuid=65534 --regid=65534 --clear-groups python3 - <<'PY'
import socket
def bind(port):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind(('127.0.0.1', port))
    return sock
dest = bind(17877)
dest.settimeout(0.25)
for port in [3478, 62001, 17654]:
    source = bind(port)
    try:
        source.sendto(b'x'*100, dest.getsockname())
        assert len(dest.recv(200)) == 100 and port != 62001
    except (PermissionError, TimeoutError):
        assert port == 62001
    source.close()
print('UDP shared limit and unrelated port OK')
PY
sleep 1.2
kill "$pid"
wait "$pid" || :
nft delete table inet electerm_remote
python3 -B quota.py &
pid=$!
sleep 1
python3 -B - <<'PY'
import quota,json
assert quota.read_quota()['used'] == quota.LIMIT
assert json.loads(quota.LIVE.read_text())['used'] == quota.LIMIT
print('UTC rollover, live status and restart OK')
PY
