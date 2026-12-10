# Self-hosting

The served mode of [deployment-modes.md](deployment-modes.md) packaged for a server: one engine process in Docker
with accounts, several workspaces, a reverse proxy for TLS. The files are in [`deploy/`](../deploy): a
`Dockerfile`, a `compose.yaml` with Caddy, the `Caddyfile`, and `entrypoint.sh`, which turns the container's
environment into engine flags.

## What the image contains and how it runs

The build stage installs the workspace from the lockfile on the `oven/bun` image (without lifecycle scripts, so
Electron is not downloaded), builds the renderer with Vite, compiles the engine with
`packages/engine/scripts/build.ts` for the build platform and copies the Linux DuckDB binding next to it, and
installs DuckDB's `httpfs` extension once, which the encrypted warehouse needs. The runtime stage is
`debian:trixie-slim` with `ca-certificates` and `curl`, a non-root user, the engine in `/app/engine`, the UI in
`/app/ui`, and the two volumes `/data` and `/workspaces`.

The container's entrypoint runs

```
etlo-engine --auth --host 0.0.0.0 --port 4317 --secrets-key-file /data/secrets.key --ui /app/ui \
  --file-access uploads --workspace team=/workspaces/team [--workspace <id>=<path>]... [--origin <url>]... \
  [--trusted-proxy <ip-or-cidr>]... [--auth-insecure-cookies]
```

with `--workspace`, `--origin`, `--trusted-proxy` and `--auth-insecure-cookies` coming from `WORKSPACES`,
`ORIGINS`, `TRUSTED_PROXIES` and `INSECURE_COOKIES`. Anything appended to the container's command line is passed
through to the engine. `--file-access uploads` means a connector's path setting can only name a file under the
workspace's `uploads/` folder; upload is the way in, the engine's disk is not the user's (it is also what `--auth`
defaults to, the flag only states it). `--trusted-proxy` names the proxy whose `X-Forwarded-For` the engine
believes, so sign-in rate limits count per client instead of per proxy; the compose file gives its network the
fixed subnet `172.28.0.0/24` and trusts that.

## First start

1. `cp deploy/.env.example deploy/.env` and set `DOMAIN`. For automatic HTTPS the name must resolve to the host
   and ports 80 and 443 must be reachable from the internet while Caddy obtains the certificate.
2. `docker compose -f deploy/compose.yaml up -d` (or `bun run docker:up`). The engine creates `secrets.key` in
   the data volume and logs a warning that says to back it up: the encrypted secrets file and the warehouses can't
   be read without it.
3. `docker compose -f deploy/compose.yaml logs engine` shows a one-time setup token: the one secret the engine
   ever logs, by design, since a headless host has no other way to hand its operator the first credential. Open
   `https://$DOMAIN`, sign up with that token: the account becomes the owner. Sign-up closes once an owner exists.
4. Set the agent's model provider key in Settings; it is stored in the encrypted secrets file.
5. Invite people from Settings → Members: an invitation is for one address, and the link it produces is what the
   invitee signs up with. Roles are viewer (reads dashboards and tables), member (edits dashboards and models,
   chats with the agent), admin (sources, connectors, secrets, schedules, members and invitations) and owner
   (owner role changes, removing owners).

## Several workspaces

`WORKSPACES=team=/workspaces/team,sales=/workspaces/sales` serves `/w/team/` and `/w/sales/` from one process,
with `/` meaning the first. An id is lowercase letters, digits and underscores, and not a DuckDB schema name such
as `main`, `temp`, `memory` or `system`. Each workspace gets its own git history,
uploads and warehouse; secrets are scoped per workspace inside the one encrypted file. `ETLO_MEMORY_LIMIT` is
divided among them.

## Hostnames and cookies

Browsers reach the engine through Caddy at `https://$DOMAIN`, which the compose file puts in `ORIGINS`. Any other
name people type, a tailnet MagicDNS name or a LAN address, goes in `ORIGINS` as well, or Better Auth refuses the
sign-in as cross-origin. Session cookies are `Secure` and `SameSite=Lax`. The desktop app's window onto a remote
engine is a browser window with the same cookies, so a host reached over plain HTTP needs `INSECURE_COOKIES=1`
for it too; `GET /api/version` reports `secureCookies`, and the UI says so when it is on a plain-http page.

## Tailscale

A tailnet is the easy way to reach the engine from everywhere without exposing it. Three shapes:

- **Compose as is, plain HTTP on the tailnet.** On the tailnet host set `DOMAIN=http://mini.tail1234.ts.net`,
  `ORIGINS=http://mini.tail1234.ts.net` and `INSECURE_COOKIES=1`. Caddy listens on port 80 only, WireGuard
  encrypts the traffic between devices, and the host's own Sharing row in the desktop app says "unencrypted".
  Only members of the tailnet can reach the host.
- **HTTPS from `tailscale cert`.** Run `tailscale cert mini.tail1234.ts.net` on the host, mount the two files
  into the Caddy container, and change the site block to the tailnet name with
  `tls /certs/mini.tail1234.ts.net.crt /certs/mini.tail1234.ts.net.key`. No `INSECURE_COOKIES`.
- **`tailscale serve` instead of Caddy.** Publish the engine on the host's loopback
  (`ports: ["127.0.0.1:4317:4317"]` on the engine service, remove the `caddy` service) and run
  `tailscale serve --bg 4317`. Tailscale terminates TLS with its own certificate; `ORIGINS` is
  `https://mini.tail1234.ts.net`.

Everyone connecting this way runs the Tailscale client. Funnel can bridge people who don't, within its port and
bandwidth limits; they sign in with their account like anyone else.

## Another reverse proxy

The engine listens on plain HTTP and expects the proxy to pass requests through unchanged. Three routes stream and
can be silent for a minute or more: `GET /api/events`, `POST /api/chat` and `POST /api/connectors/<id>/test`, each
also under `/w/<id>/`. Turn response buffering off and raise or remove the read timeout on those paths. For nginx
that is `proxy_buffering off; proxy_read_timeout 1h; proxy_http_version 1.1;` on a `location ~
^(/w/[^/]+)?/api/(events|chat|connectors/[^/]+/test)$` block. Caddy needs only `flush_interval -1`, which the
shipped `Caddyfile` sets. Pass the proxy's address or range as `--trusted-proxy` (`TRUSTED_PROXIES` in the
container) so the engine reads the client's address from its `X-Forwarded-For`; without it every request looks
like the proxy and one person's failed sign-ins lock everyone out for ten seconds.

## Backups

Two things need backing up; the warehouse does not, it resyncs.

- **`/data`**, as a whole: `secrets.key`, `secrets.json` and `auth.sqlite`. It is small. Keep the copy of
  `secrets.key` somewhere the compromise of the backup medium does not also hand over `secrets.json`, or encrypt the
  backup.
- **Each workspace**, as a git bundle, which is one file with the full history:

  ```sh
  docker compose -f deploy/compose.yaml exec engine \
    sh -c 'cd /workspaces/team && git bundle create - --all' > team-$(date +%F).bundle
  ```

  Restore with `git clone team.bundle /workspaces/team` into a fresh volume; the engine rebuilds the warehouse by
  syncing. `uploads/` is not versioned, so a bundle does not carry uploaded CSVs: copy that folder alongside, or
  keep the originals.

Stop the engine (`docker compose stop engine`) before copying `auth.sqlite` or a warehouse file directly; both are
databases with write-ahead logs.

## Upgrading

Change the tag in `ETLO_IMAGE` (or pull the repo and `docker compose build`), then `docker compose up -d`.
The engine applies the auth database's migrations on open. Workspaces have no migrations yet: until there are users,
a release may change their layout without carrying old ones forward. The UI the engine serves always matches it, so
there is nothing to keep in step on the clients. The desktop app only updates itself and its local sidecar; a
remote connection uses the UI the server sends. Downgrades are not supported; take the backups above first.

## Health and logs

`GET /api/version` is the container's health check. `docker compose logs -f engine` is the engine log; set
`ETLO_LOG_LEVEL=debug` for more. No secret appears in it except the one-time setup token on the first start,
which is worthless once the owner exists.
