# Native Linux egress meter

Use Python 3.9+, nftables with named quotas and systemd. Run the broker and
coturn as the same non-root user. The supplied policy assumes local TCP 3478 and
5349, UDP 3478 and UDP relays 62000–62063. Adapt the rules to the actual socket
ports before installing, including any other listening interfaces. A redirect
from public 443 to local 5349 is counted before reverse NAT.

Create a root-owned `/etc/electerm-remote/.env` readable by the broker group,
mode 0640. Only include these settings in the shared file. Keep secrets separate.
Replace device, numeric UID and TCP port with the host's public interface, service
user and external signaling listener. A separate proxy requires its own match.

```ini
MAX_DAILY_GB=20
EGRESS_DEVICE=enp0s6
SERVICE_UID=1002
SIGNAL_PORT=23457
```

From the repository root, install the meter as an administrator.

```sh
sudo install -D -m 0644 deploy/quota.py /usr/local/lib/electerm-remote/quota.py
sudo install -m 0644 deploy/electerm-remote-quota.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now electerm-remote-quota
sudo nft list table inet electerm_remote
cat /run/electerm-remote/quota.json
```

Use the same MAX_DAILY_GB in the broker's .env or symlink the shared file if
there is no existing .env. Restart both services after changing it. Confirm usage
increases during a real relay session. Only the meter has CAP_NET_ADMIN.
The dedicated table survives broker restarts. An on-disk checkpoint in
`/var/lib/electerm-remote` is updated when usage changes, about once a second.
An abrupt host failure can lose the latest unsaved traffic. Stopping the meter
leaves the existing kernel quota in place. To disable it, remove MAX_DAILY_GB
from the broker, restart the broker, disable and stop the meter service, then
delete just the `inet electerm_remote` table.

To exercise a small remaining budget, rollover and recovery without affecting
the host, run `sudo unshare -n bash check-quota.sh` from this directory.

## TURN bandwidth

For the public service profile use `MAX_DAILY_GB=100` with the meter above and
`TURN_LIMIT_MBPS=5` for coturn. Keep the latter in the broker's private environment
or an additional file such as `limits.env`. Leave the shared meter file separate.
One decimal Mbps equals 125,000 bytes/s. At 5 Mbps use `max-bps=625000` per
allocation per direction. Multiple allocations can contribute to a single session.

On Linux, with a backup of the relay config and no live sessions, run the following
as the user that owns the config. Use the same environment when starting the broker.

```sh
node --env-file=limits.env deploy/turn-rate.js /path/to/turnserver.conf
```

This opt-in helper rewrites just one existing numeric `max-bps` directive, using an
atomic replacement with mode 0600. The relay must run as the same user. Restart
coturn to load the change and the broker to refresh its display. Starting the broker
alone only changes the display. Keep allocation quotas, overall bandwidth limits,
peer restrictions and metering enabled independently.

## Optional coturn notices

The stock TURN protocol may silently drop packets at the per-allocation speed
limit. On native Linux with coturn 4.19.2, run `python3 /path/to/coturn-notices.py`
from a disposable copy of the coturn source tree and rebuild the whole server.
Keep the original executable for rollback. Set `ELECTERM_NOTICE_SOCKET` to the
same absolute Unix socket path in both processes, inside a private mode 0700
directory owned by their common user. Start one broker only. Keep the broker's
`TURN_LIMIT_MBPS` in sync with coturn as described above.

The hook reports the first speed or allocation limit per allocation, with the
short-lived username, only to the local socket. It never sends passwords. The
broker accepts known categories for an existing pair, and sends each category
once to peers that opted in via `notices: true`. A speed warning does not end
the call. With stock coturn the client can still report TURN allocation errors
returned by WebRTC. No hook is needed for the daily egress cap.
