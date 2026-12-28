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
2. Copy the invitation into **Quick Connect** on the viewer. Enter the temporary password separately. Share both only with someone you trust.
3. The host must approve the viewer before capture starts. Only approve someone you expect. Stop sharing to end the session. Each new session requires a fresh invitation.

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
| `MAX_SESSIONS` | 10 | Pool size including pairs still connecting |
| `SESSION_SECONDS` | 300 | Duration once both control channels open, 1–86400 |
| `MAX_WAITING` | 100 | Separate limit for unpaired hosts |
| `INVITE_SECONDS` | 600 | Invitation lifetime, 1–1800 |
| `STUN_URL` | `stun:stun.cloudflare.com:3478` | Replace with your own STUN server or set empty to disable |
| `TURN_URLS` | empty | Comma-separated TURN URLs for restrictive networks |
| `TURN_SECRET` | empty | Server-only shared secret for coturn REST authentication |
| `BIND`, `PORT` | `127.0.0.1`, `8787` | Native Node listener. Compose binds the container internally and publishes on loopback |

A join reserves a slot synchronously. Setup has a separate 60-second deadline. When full, new hosts and new joins get a capacity error. Existing sessions keep running. A rejected join leaves its waiting invitation usable until expiry. Disconnect, time limit, failed authentication or denied consent ends a pair and releases its slot. Closing or restarting the server ends its sessions. Quotas are per session, with no daily account limit.

## Optional TURN relay

The default STUN service helps peers discover an Internet route. Some corporate and mobile networks require TURN. Run [coturn](https://github.com/coturn/coturn) separately with time-limited REST credentials, the same high-entropy shared secret, a realm, working public relay addresses and the appropriate UDP relay port range. Use a valid certificate for TURN over TLS. Provide these settings privately through the server environment.

```ini
TURN_URLS=turn:relay.example.org:3478?transport=udp,turns:relay.example.org:5349?transport=tcp
TURN_SECRET=<replace with a unique random secret of at least 32 characters>
```

Never commit the secret. Enforce allocation, bandwidth and peer-address restrictions on the TURN server, including denial of private, link-local and loopback destinations. Each paired client receives a separate credential valid for setup plus the configured session duration. An issued credential may remain usable after the desktop disconnects. The signaling pool does not enforce TURN bandwidth or revoke outstanding allocations. Test relay-only connections before serving a public audience.

## Protocol and portability

- Desktop clients connect to `/v1`. The host sends a text JSON message with `type: "host"`. The broker returns `waiting` with a random 128-bit `room` and `seconds`. A viewer sends `type: "join"` and that room.
- Both receive `paired` with `seconds` and `iceServers`. Binary frames carry a bounded, end-to-end TLS stream between desktops. Electerm binds its password proofs to this inner connection before exchanging SDP and ICE candidates. The broker sees connection metadata and timing. Direct peers can learn each other's IPs.
- Each client sends `active` once its WebRTC control channel opens. Both get `started` and enforce the lease. The server closes both sockets on expiry. Modified peers could keep a direct connection alive outside the official apps. Enforcing a hard media quota would require a controlled relay.
- Close codes are 4400 for protocol errors, 4401 for session expiry, 4404 for unavailable invitations, 4408 for timeouts, 4410 for disconnection and 4429 for a full pool. The broker pings every 15 seconds. Signaling is capped at 512 KiB and 512 binary frames per pair.

A future Cloudflare Worker can implement the same WebSocket protocol using Durable Objects. Use a single admission coordinator for the pool with expiring reservations and idempotent release. Independent per-room counters would multiply the limit. A different ICE provider can supply short-lived credentials without changing the desktop protocol.

## License

MIT
