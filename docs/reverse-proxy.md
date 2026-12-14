# Running DecaTone Behind a Reverse Proxy

DecaTone works behind Nginx, Nginx Proxy Manager, Caddy, Traefik or any proxy that forwards HTTP and WebSocket traffic. The proxy usually terminates HTTPS and passes plain HTTP to DecaTone on port `4000`.

DecaTone has to know which proxy to trust. Only trusted proxies may tell it the real client address (`X-Forwarded-For`) and whether the browser used HTTPS (`X-Forwarded-Proto`). If the proxy isn't trusted, every client looks like the proxy's address and shares one set of rate limits, session cookies lose the `Secure` flag, and links are built with `http://`. If too much is trusted, any client can fake its address.

## Setting it up

### First-run setup (OOBE)

With **Networking & TLS Mode** set to **Reverse Proxy / HTTP Mode**, the setup wizard asks:

1. **Is DecaTone behind a reverse proxy?** Choose **No** when browsers and phones connect directly. Choose **Yes** when traffic goes through a proxy.
2. **Trusted proxy addresses.** These are IPs, CIDR ranges or the presets `loopback` (127.0.0.1, ::1), `uniquelocal` (10/8, 172.16/12, 192.168/16, fc00::/7) and `linklocal`. Choosing **Yes** pre-fills `loopback, uniquelocal`, which works for most home and Docker setups. Narrowing it is recommended, though: once the test finds your proxy, it offers **Use only <proxy IP>** (and **Use network <subnet>** for Docker) to replace the broad default.
3. **Public URL** (optional) is the address people use, for example `https://phone.example.com`. Links in emails use it. An `https://` URL also tells the test to expect HTTPS.
4. **Test proxy setup.** Open the wizard *through your proxy's address* and press the button. Nothing is saved by the test. It checks your current answers against what the server actually sees.

### Later: Admin Center

**Admin Center → Settings → Networking, TLS Termination & Reverse Proxy** has the same controls and the same test. Changes apply immediately, with no restart. The page also warns when DecaTone has received proxy headers from an address it doesn't trust (and ignored them), when an old hop-count setting was migrated (see below), when `TRUST_PROXY` is a hop count, and when the saved or environment value is invalid.

### Environment variables (Docker)

| Variable | Default | Effect |
| :--- | :--- | :--- |
| `TRUST_PROXY` | _(empty)_ | Trusted proxies, in the same format as the Admin Center field. When set it **overrides** the saved setting and the UI field becomes read-only. An invalid value is logged and treated as `false` (proxy headers ignored). |
| `PUBLIC_BASE_URL` | _(empty)_ | Public URL. When set it overrides the saved setting. |

Precedence: `TRUST_PROXY` env > Admin Center / setup wizard value > default `false` (no proxy trusted).

Accepted `TRUST_PROXY` values:

- `false` / empty: no proxy. `X-Forwarded-*` headers are ignored.
- An address list such as `172.18.0.2`, `172.18.0.0/16, loopback`, or `loopback, uniquelocal`.
- A hop count `1`-`10` (**`TRUST_PROXY` only**). It still works but logs a deprecation warning at startup, because it also trusts clients that bypass the proxy and connect directly. The legacy value `true` means 1 hop. The setup wizard, Admin Center, and **Test proxy setup** no longer accept hop counts. Express' "trust everything" mode is never used.

## What the test checks

| Check | Pass | Warn / fail examples |
| :--- | :--- | :--- |
| Proxy trusted | The request came through a trusted proxy | "Requests arrive via proxy 172.18.0.2, which isn't in your trusted list" (with a one-click **Trust detected proxy** / **Trust Docker network** button) |
| Client address | DecaTone sees your real IP. That is the address rate limits count. | "Your own address is trusted": the trusted range also covers clients, so they could fake their address |
| Spoofing | The browser sends a fake `X-Forwarded-For: 198.51.100.77`, and it is ignored | "Client addresses can be faked": the trust list is too broad or the hop count too high |
| HTTPS | DecaTone knows the browser used HTTPS | "HTTPS is terminated at the proxy but it isn't sending X-Forwarded-Proto" |
| Host header | The proxy passes the original `Host` | "Proxy rewrites the Host header": live WebSockets and some form posts would be refused |
| WebSocket | `/ws/proxy-check` upgrades through the proxy, and the client IP matches | "WebSocket upgrade failed": the proxy isn't forwarding `Upgrade` / `Connection` |

The check endpoints (`GET /api/setup/proxy-check`, `GET /api/admin/proxy-check`, and the `/ws/proxy-check` WebSocket) only echo the caller's own connection details. `GET /api/setup/proxy-check` and `/ws/proxy-check` work without login only until setup is complete; after that `GET /api/setup/proxy-check` returns `403`, while `GET /api/admin/proxy-check` and `/ws/proxy-check` require an admin. All three are rate limited.

## Example configurations

### Nginx

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
  listen 443 ssl;
  server_name phone.example.com;
  ssl_certificate     /etc/ssl/phone.example.com/fullchain.pem;
  ssl_certificate_key /etc/ssl/phone.example.com/privkey.pem;
  client_max_body_size 256m;           # backup restores (up to 250 MB) and firmware uploads

  location / {
    proxy_pass http://127.0.0.1:4000;  # or http://decatone:4000 on a Docker network
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;  # keeps the port if it isn't 443 ($host drops it)
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;              # WebSockets (web phone, ESP32)
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 1h;                               # long-lived phone sockets
  }
}
```

Trust: `TRUST_PROXY=loopback` when Nginx runs on the same host, or Nginx's container address / Docker network range.

### Caddy

```caddyfile
phone.example.com {
  reverse_proxy 127.0.0.1:4000
}
```

Caddy passes `Host`, sets `X-Forwarded-For` / `X-Forwarded-Proto`, and proxies WebSockets by default. By default it also replaces any client-supplied `X-Forwarded-For` instead of appending to it.

### Traefik (Docker labels)

```yaml
services:
  decatone:
    image: tylerhats/decatone:latest
    environment:
      - TRUST_PROXY=172.30.0.0/24          # the proxy network below
      - PUBLIC_BASE_URL=https://phone.example.com
    networks: [proxy]
    labels:
      - traefik.enable=true
      - traefik.http.routers.decatone.rule=Host(`phone.example.com`)
      - traefik.http.routers.decatone.entrypoints=websecure
      - traefik.http.routers.decatone.tls.certresolver=le
      - traefik.http.services.decatone.loadbalancer.server.port=4000
networks:
  proxy:
    ipam:
      config:
        - subnet: 172.30.0.0/24
```

### Docker networks: exact address or range?

A container's address can change when it is recreated, so trusting the Docker network range (for example `172.18.0.0/16`) survives restarts. But every container on that network is then trusted too. If other containers on the network act as clients, they could fake their address, and the spoofing check will say so. A dedicated proxy network with a fixed subnet, or a fixed `ipv4_address` for the proxy, gives you both stability and a tight trust list.

## ESP32 phones

Phones use the `/ws/phone` WebSocket, `/api/phone/enroll` and the firmware endpoints. They work both directly (for example on the LAN at `http://decatone:4000`) and through the proxy. Without forwarding headers the phone's own address is used. Through a trusted proxy, its real address comes from `X-Forwarded-For`. Phones send no `Origin` header, so the browser Origin check doesn't apply to them.

## Upgrading from older versions

- `false` stays off.
- **Saved hop counts are migrated automatically.** On the first start after upgrading, a saved `1`, `2`, `true` (or the old **Enable (1 hop)** button value) becomes `loopback, uniquelocal`. Old hop-count setups were almost always a proxy on the same host or a private/Docker network, so they keep working, and clients that bypass the proxy can no longer fake their address. The migration is logged once. Admin Center then shows a notice asking you to run **Test proxy setup** and narrow the list, and the notice goes away when you save. If your proxy has a public IP address, add that address after upgrading.
- A hop count in `TRUST_PROXY` is left alone (the environment belongs to you) but logs a warning recommending an address.
- WebSocket client addresses (shown for phone enrollment and used for the unpaired-registration limit) are now resolved the same way as for HTTP requests. Before, any non-false setting took the first `X-Forwarded-For` entry, which a client could fake.
- Invalid values are now rejected when saved. An invalid `TRUST_PROXY` is logged and treated as `false` instead of being passed to Express.
