# Electerm Remote Server

Pair two [Electerm desktop apps](https://github.com/electerm/electerm) across the Internet. The server matches one viewer with one waiting host. Both apps make outbound connections. Screen video and input use WebRTC, directly when possible and through an optional TURN relay otherwise.

This is a preview for the Internet mode of Electerm Remote. LAN-only releases cannot join these invitations. The server has no dependency on a hosted Electerm account, a database or a Cloudflare account.

## Try it on one computer

Use Node.js 22 or newer.

```sh
git clone https://github.com/electerm/electerm-remote-server.git
cd electerm-remote-server
npm ci
npm test
npm start
```

The default listener is `127.0.0.1:8787`. Check [local health](http://127.0.0.1:8787/healthz) for the number of paired sessions, capacity and waiting invitations. Use two separate desktop instances with the Internet feature.

1. On the host, open **Settings → Electerm Remote → Custom server**, enter `127.0.0.1:8787` and select **Start sharing**.
2. Copy the invitation into **Quick Connect** on the viewer. Enter the password separately. Share both only with someone you trust.
3. The host must approve the viewer before capture starts. Only approve someone you expect. Stop sharing to end the session. Temporary-only invitations are single use.

For repeated connections, set a static password on the host. Paste the **Static link** into the **Host** field of an Electerm Remote bookmark on the viewer, or choose **New bookmark** from the viewer toolbar. Password updates keep the same link. Deleting the password retires it. The host can listen automatically on startup and must approve every Internet connection. Waiting, setup, session and traffic limits apply to both types of links.

Only the literal loopback host `127.0.0.1` uses plain WebSocket transport for local testing. The invitation contains the server address, so use a reachable TLS hostname for separate computers.

## Self-host with Docker Compose

Use one server process for the whole pool. The Compose file publishes only to loopback. Put a TLS reverse proxy on the same machine and give it a hostname with a valid certificate. For example, a Caddy site for a hostname you control can forward WebSocket upgrades like this.

```caddyfile
remote.example.org {
    reverse_proxy /v1 127.0.0.1:8787
}
```

Set limits in a local `.env` before starting. For example, allow five sessions of up to one hour each.

```ini
MAX_SESSIONS=5
SESSION_SECONDS=3600
```

```sh
docker compose up --build -d
curl http://127.0.0.1:8787/healthz
```

Use `remote.example.org:443` as the custom server in Electerm. Keep the proxy's idle timeout above 45 seconds and allow WebSocket ping/pong frames. Keep the health endpoint private. Configure connection and request rate limits at the reverse proxy. Restrict access to a trusted network if the service is private. The broker accepts any compatible desktop client that can reach it. The desktop password authenticates the viewer to the host, not subscribers to your service.

## Configuration

| Environment variable | Default | Meaning |
| --- | --- | --- |
| `ADMIN_TOKEN` | unset | Enable the private read-only session dashboard with a separate random token |
| `TURN_LIMIT_MBPS` | unset | Display the per-allocation rate configured separately in coturn |
| `MAX_DAILY_GB` | unset | Optional shared daily server egress in whole decimal GB. Requires an egress meter (below). |
| `DAILY_USAGE_FILE` | `/run/electerm-remote/quota.json` | Read-only traffic report from the meter |
| `MAX_SESSIONS` | 10 | Pool size including pairs still connecting |
| `SESSION_SECONDS` | 300 | Duration once both control channels open, 1–86400 |
| `MAX_WAITING` | 100 | Separate limit for unpaired hosts |
| `INVITE_SECONDS` | 600 | Invitation lifetime, 1–1800 |
| `STUN_URL` | `stun:stun.cloudflare.com:3478` | Replace with your own STUN server or set empty to disable |
| `TURN_URLS` | empty | Comma-separated TURN URLs for restrictive networks |
| `TURN_SECRET` | empty | Server-only shared secret for coturn REST authentication |
| `BIND`, `PORT` | `127.0.0.1`, `8787` | Native Node listener. Compose binds the container internally and publishes on loopback |

A join reserves a slot synchronously. Setup has a separate 60-second deadline. When full, new hosts and new joins get a capacity error. Existing sessions keep running. A rejected join leaves its waiting invitation usable until expiry. Disconnect, time limit, failed authentication or denied consent ends a pair and releases its slot. Closing or restarting the server ends its sessions. The daily traffic budget is shared by everyone using the same server.

## Daily traffic limit

Node loads the local `.env` on startup. Existing environment variables take priority.
For a 20 GB allowance set `MAX_DAILY_GB=20` and restart the broker and meter. Omit the
setting for unlimited traffic. One GB is 1,000,000,000 bytes. The budget resets at
00:00 UTC. Start counting when the meter is enabled. No earlier usage is estimated.

The broker cannot measure WebRTC traffic by itself. For a native Linux installation
with coturn on the same host, use the [nftables meter](deploy/README.md). It counts
outgoing signaling and TURN packets on the public interface, including IP headers.
It excludes incoming packets, unrelated applications and direct peer media.
The kernel blocks TURN output at the cap, including pre-existing allocations. The
broker closes active sessions and invitations and rejects new ones when the meter
reports exhaustion. Signaling stays reachable to explain the limit, so there can
still be a small amount of traffic after the cutoff. This is not a cloud billing cap.

Other meters must atomically publish a JSON report every second with `day` (UTC
YYYY-MM-DD), `timestamp` (Unix milliseconds), `used` and `bytes` (used and allowed
bytes). Enforce the same limit at the relay. For containers, meter actual host or
forwarded traffic and bind-mount the report directory read-only at
`/run/electerm-remote`. Missing, mismatched, invalid or stale reports block sessions
with a separate metering error after at most ten seconds. The broker never trusts
a client-supplied byte count.

## Optional TURN relay

The default STUN service helps peers discover an Internet route. Some corporate and mobile networks require TURN. Run [coturn](https://github.com/coturn/coturn) separately with time-limited REST credentials, the same high-entropy shared secret, a realm, working public relay addresses and the appropriate UDP relay port range. Use a valid certificate for TURN over TLS. Provide these settings privately through the server environment.

```ini
TURN_URLS=turn:relay.example.org:3478?transport=udp,turns:relay.example.org:5349?transport=tcp
TURN_SECRET=<replace with a unique random secret of at least 32 characters>
```

Never commit the secret. Enforce allocation, bandwidth and peer-address restrictions on the TURN server, including denial of private, link-local and loopback destinations. Each paired client receives a separate credential valid for setup plus the configured session duration. An issued credential may remain usable after the desktop disconnects. Use a relay-side meter to enforce the optional daily quota on outstanding allocations. Test relay-only connections before serving a public audience.

## Private session dashboard

By default both `/admin` and `/admin/data` return 404. To enable them, generate a
separate random token with `openssl rand -hex 32`, set `ADMIN_TOKEN` in the
broker's private environment and restart it when idle. Restarting disconnects
existing sessions. Never reuse the TURN secret or a desktop password.

Keep both routes on loopback. For a remote server, forward the broker port in
an SSH tunnel and open [the admin page](http://127.0.0.1:8787/admin) locally.
For a custom HTTPS wrapper, route those two exact paths to
`broker.admin(req, res)` only when the handler is enabled and access is private.
Keep the public status site on `/api/status` only.

Enter the token in the form. The page keeps it in memory and sends it as a
Bearer header on each data request. **Lock** or reload to clear it. The view
refreshes every five seconds. Anonymous IDs last for one pair. A slot is
occupied from pairing through setup and the connected session. The countdown
switches to the session lease once both endpoints confirm their channels.

The [coturn notice hook](deploy/README.md#optional-coturn-notices) supplies
the event list. The dashboard shows up to 50 events from the last 15 minutes,
deduplicated by session, endpoint, phase and reason. The broker keeps no event
history across restarts. No events can also mean the hook is absent.

One session can request several TURN allocations. An allocation quota or relay
capacity event during setup can be followed by a successful connection on a
different route. A speed event means coturn applied a rate limit to one
allocation. The broker cannot see which route WebRTC selected or measure the
video bitrate. Session slots, relay allocations and daily egress are separate.

## Protocol and portability

- Desktop clients connect to `/v1`. The host sends a text JSON message with `type: "host"`. The broker returns `waiting` with a random 128-bit `room` and `seconds`. A viewer sends `type: "join"` and that room.
- For a reusable link, the host sends `type: "host-static"` and `key`, a 64-character lowercase hex string derived per server from a random private seed. The room is the lowercase SHA-256 hex digest of the UTF-8 key string. The viewer receives only this digest in the `/host/` link and joins with the same `join` message. Keep the key private and avoid logging WebSocket payloads. Registration lasts for one socket and is reserved while paired. Another registration or join while busy returns 4409. The host can register again after disconnect. The server stores no persistent mapping.
- Both receive `paired` with `seconds` and `iceServers`. Binary frames carry a bounded, end-to-end TLS stream between desktops. Electerm binds its password proofs to this inner connection before exchanging SDP and ICE candidates. The broker sees connection metadata and timing. Direct peers can learn each other's IPs.
- Each client sends `active` once its WebRTC control channel opens. Both get `started` and enforce the lease. The server closes both sockets on expiry. Modified peers could keep a direct connection alive outside the official apps. Enforcing a hard media quota would require a controlled relay.
- Close codes are 4400 for protocol errors, 4401 for session expiry, 4404 for unavailable invitations, 4408 for timeouts, 4410 for disconnection, 4420 for the daily traffic limit, 4429 for capacity and 4503 for unavailable metering. Close reasons distinguish `daily:20` (GB), `sessions:10`, `waiting:100`, `connections`, `expired:300`, `invitation:600`, `setup:60` (seconds), `frames:512`, `bytes:512` and `buffer:256` (KiB). The broker pings every 15 seconds. Signaling is capped at 512 KiB and 512 binary frames per pair.

A future Cloudflare Worker can implement the same WebSocket protocol using Durable Objects. Use a single admission coordinator for the pool with expiring reservations and idempotent release. Independent per-room counters would multiply the limit. A different ICE provider can supply short-lived credentials without changing the desktop protocol.

## License

MIT

## Public availability API

Expose only GET and HEAD on `/api/status` through your HTTPS proxy. Proxy to the
broker listener or use `broker.publicStatus(req, res)` in a custom HTTPS wrapper.
Keep `/healthz` on loopback. The public response contains server time, aggregate
session and invitation counts and limits, shared traffic usage rounded down to
decimal MB, the UTC reset time and the relay TLS check. No room IDs, credentials,
client addresses or per-session details are returned.

A status of `operational` means the broker is reachable and accepting invitations.
Other states include `sessions_full`, `invitations_full`, `quota_exhausted`,
`meter_unavailable`, `checking` and `degraded`. Traffic is null without a quota.
An unavailable meter gives null usage. Relay TLS defaults to `unmonitored`.
To monitor a local relay from a wrapper, pass a `relayStatus` callback in the
broker configuration and use `monitorRelay(server, { host, port, servername })`
from status.js. This tests the listener and certificate every 30 seconds.
It does not allocate a relay or test media. The separate
[status site](https://github.com/electerm/electerm-remote-status) can serve an
outage message even when the broker is unreachable.
