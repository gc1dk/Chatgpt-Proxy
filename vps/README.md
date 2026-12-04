# AI Gateway on a VPS

This folder turns the local AI Gateway into a small always-on service on a Linux VPS: Docker Compose with automatic HTTPS, or a hardened systemd install with Caddy/nginx. Both paths use the same persistent Chromium profile, chat store, usage accounting and API protocols.

> **Unofficial project.** It drives the public chat website with a normal browser session. It does not bypass authentication, paywalls, quotas or rate limits. Read [Security](#security-checklist) and [Limitations](#limitations-on-a-vps) before exposing anything.

![AI Gateway chat UI](../docs/chat.png)

---

## Contents

- [Choose a deployment path](#choose-a-deployment-path)
- [What you need](#what-you-need)
- [Security before you start](#security-before-you-start)
- [Option A — Docker Compose](#option-a--docker-compose)
- [Option B — systemd, Caddy and nginx](#option-b--systemd-caddy-and-nginx)
- [Configuration for a VPS](#configuration-for-a-vps)
- [Operations](#operations)
- [Troubleshooting](#troubleshooting)
- [Security checklist](#security-checklist)
- [Limitations on a VPS](#limitations-on-a-vps)
- [Files in this folder](#files-in-this-folder)
- [Quick reference](#quick-reference)

---

## Choose a deployment path

| | **Docker Compose** | **systemd (bare metal)** |
| --- | --- | --- |
| Best for | Most VPS users; clean upgrades and rollbacks | Hosts that should not run Docker; maximum control |
| Installs | Node, Chromium and dependencies inside an image | Node 22 (if needed), Chromium and Linux libraries on the host |
| TLS | Caddy container, automatic HTTPS | Caddy or nginx on the host |
| Persistent data | `gateway-data` Docker volume at `/data` | `/var/lib/ai-gateway` |
| Headed login | Optional VNC login image (included) | Optional VNC helper (included) |
| Updates | `bash update.sh` | Re-run `vps/install.sh` |
| Backups | `backup.sh` / `restore.sh` | `backup-host.sh` / `restore-host.sh` |
| Hardening | Container + firewall | systemd sandboxing + firewall |

Both paths are **single-tenant**. Do not hand the URL to a team and treat it as a multi-user API: one token controls one browser session and one set of stored chats.

---

## What you need

- **Ubuntu 22.04/24.04 or Debian 12** on x86_64. Other modern Linux distributions usually work with Docker; the installer targets Debian/Ubuntu + systemd.
- **2 vCPU, 2 GB RAM minimum; 4 GB recommended.** Chromium is the memory consumer. Add 1–2 GB of swap on a 2 GB host.
- **20 GB disk** for the image, Chromium, profile and backups. The Docker image is roughly 1.5–2.5 GB.
- **A DNS name** such as `gateway.example.com` for automatic HTTPS. A plain IP works only for a temporary HTTP test.
- **Outbound HTTPS** from the VPS to the driven site. Ports 80 and 443 inbound for Caddy/nginx. Do **not** expose port 3000 publicly.
- **A ChatGPT account** only if you want signed-in mode. Guest mode needs no account, but datacenter IPs are often challenged and guest quotas are small.
- A local VNC viewer only for the optional login step: Remmina, TigerVNC, RealVNC, macOS Screen Sharing, etc.

---

## Security before you start

1. **Set `AUTH_TOKEN` before the first public request.** It is the only application-level authentication. The gateway refuses to bind a non-loopback address without it. Without a token, anyone can spend your browser session and read every stored chat.
2. **Use HTTPS.** The included Caddy configuration gets a certificate automatically. `DOMAIN=:80` is for a quick test on a trusted network only.
3. **Open only 22, 80 and 443.** The gateway itself listens on loopback on bare metal and on an unpublished Docker network port. Never publish 3000 or VNC 5900 to the internet.
4. **Keep the VPS updated.** Browser engines and the upstream site change constantly.
5. **Treat the profile and backups as credentials.** `profile/` contains cookies; `chats.json` contains prompts; `.env` contains the token.
6. **This is not a multi-tenant service.** There are no per-user quotas, audit separation or isolated browser contexts. Run one tenant per VPS/profile.

---

## Option A — Docker Compose

### 1. Prepare the host

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl ca-certificates ufw

# SSH first, then the web ports. Do not open 3000 or 5900.
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 443/udp
sudo ufw --force enable
```

Optional but recommended on a 2 GB VPS:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

### 2. Install Docker

Use Docker's official convenience script for a new personal VPS, or follow Docker's apt repository instructions if you prefer package pinning.

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER"
```

Log out and back in (or run `newgrp docker`) so the group membership applies, then:

```bash
docker version
docker compose version
```

### 3. Put the project on the VPS

From your computer, copy the checkout without local state:

```bash
rsync -av \
  --exclude node_modules \
  --exclude profile \
  --exclude .env \
  --exclude test/tmp \
  ./ user@YOUR_VPS:/opt/ai-gateway/
```

`scp -r` or WinSCP work too. If you keep the project in Git, clone your fork to `/opt/ai-gateway` instead.

### 4. Configure the stack

```bash
cd /opt/ai-gateway/vps
cp .env.example .env
chmod 600 .env
```

Edit `.env` and set at least:

```dotenv
DOMAIN=gateway.example.com
AUTH_TOKEN=replace-with-a-long-random-token
```

Generate a token:

```bash
openssl rand -hex 32
```

Point an **A record** (and AAAA if you use IPv6) at the VPS. If you use Cloudflare's proxy, set the record to **DNS only** for the initial certificate, or configure a DNS challenge separately. Wait for DNS to resolve before starting Caddy.

Run the built-in preflight:

```bash
bash preflight.sh
```

It rejects the example domain/token, checks token length and validates the Compose file. It does not replace UFW, DNS or good judgment.

### 5. Start it

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f gateway
```

The first build downloads Node, Chromium and Linux libraries. Expect several minutes and a large image. `Ctrl+C` only stops following logs; the containers keep running.

Check the gateway from inside the container (its port is intentionally not published):

```bash
docker compose exec gateway node vps/smoke.js
```

Sample output:

```text
AI Gateway smoke test
  target: http://127.0.0.1:3000
  auth:   token supplied
  mode:   quick

  PASS  GET /health returns 200 — HTTP 200
  PASS  health payload is ok
  ...
ALL PASSED — 15 checks
```

Run a real completion when the upstream is cooperating:

```bash
docker compose exec gateway node vps/smoke.js --full
```

`--full` can fail with `empty_reply` or a rate-limit message when the guest session is limited. Re-run the quick check: if that passes, the proxy is healthy and the upstream is the problem.

### 6. Open the UI

Browse to `https://gateway.example.com` and enter `AUTH_TOKEN` when prompted. The UI stores the token in local storage.

Check Caddy's certificate if HTTPS does not come up:

```bash
docker compose logs caddy
```

From another machine:

```bash
curl -fsS https://gateway.example.com/health
```

### 7. Sign in to the upstream (optional)

The Docker stack starts in guest mode. Guest mode is enough to test, but datacenter IPs are commonly rate-limited. For signed-in mode, use the included headed-login overlay:

```bash
cd /opt/ai-gateway/vps

# Build the normal image first.
docker compose build gateway

# Stop the gateway so only one process owns the profile.
docker compose stop gateway

# Start a temporary visible Chromium inside Xvfb, with VNC on loopback.
docker compose --profile login \
  -f docker-compose.yml \
  -f docker-compose.login.yml \
  run --rm --build --service-ports login
```

On your computer, tunnel the VNC port:

```bash
ssh -L 5900:127.0.0.1:5900 user@YOUR_VPS
```

Connect a VNC viewer to `127.0.0.1:5900`. A 600×1000 desktop appears with the browser. Sign in, complete any email code or challenge, and wait until the chat UI is usable.

Press `Ctrl+C` in the terminal running the login container. Start the normal service again:

```bash
docker compose up -d gateway
docker compose exec gateway node vps/smoke.js
```

The profile is stored in the `gateway-data` volume, so the login survives restarts and updates. The VNC server has no password, but Compose publishes it only on `127.0.0.1`; keep the SSH tunnel private and close it when finished.

> The login container shares the gateway volume. Never run it while the normal gateway is running, or Chromium will fight over the profile.

### 8. Logs, status and restarts

```bash
docker compose ps
docker compose logs -f gateway
docker compose logs -f caddy
docker compose restart gateway
docker compose stop
docker compose start
```

Compose rotates container logs (`10 MB × 3`). Caddy's data and certificates live in named volumes.

### 9. Update

Back up first, then rebuild:

```bash
cd /opt/ai-gateway/vps
bash backup.sh
bash update.sh
docker compose exec gateway node vps/smoke.js
```

`update.sh` builds with the latest base image, pulls Caddy, recreates containers and preserves the `gateway-data` volume. To roll back, check out the previous source and run `update.sh` again.

Changing files in the project? Copy them to `/opt/ai-gateway` and rebuild:

```bash
docker compose up -d --build gateway
```

### 10. Back up and restore

```bash
cd /opt/ai-gateway/vps
bash backup.sh
ls -lh backups/
```

`backup.sh` briefly stops the gateway for a consistent profile snapshot, archives the named `/data` volume, writes mode `0600`, and keeps two weeks of local snapshots. Copy archives off the VPS; they contain login cookies and chats.

Restore:

```bash
bash restore.sh backups/ai-gateway-20260101T000000Z.tar.gz
```

Type `RESTORE` at the prompt. The script validates the archive, stops the gateway, snapshots the current volume next to the archive, then replaces the volume contents and starts the gateway again. If extraction fails, it restores that snapshot automatically. Back up `vps/.env` separately — it is not in the Docker archive.

### 11. Use an existing reverse proxy

If Caddy or nginx already runs on the host, do not start the bundled Caddy. Publish the gateway on loopback only:

```bash
docker compose -f docker-compose.yml -f docker-compose.host-proxy.yml up -d gateway
```

Then proxy `https://gateway.example.com` to `http://127.0.0.1:3000`. Copy the streaming settings from `Caddyfile.host` or `nginx.conf`. The override also works for a temporary local check.

### 12. Stop or remove the stack

```bash
# Stop containers, keep data
docker compose down

# Remove containers and the gateway data volume (chats, profile, settings)
docker compose down -v

# Remove local images
docker image rm ai-gateway:local ai-gateway-login:local 2>/dev/null || true
```

`down -v` also removes Caddy's certificate volumes. Removing the data volume signs you out and deletes every chat. Back up first.

---

## Option B — systemd, Caddy and nginx

This path installs the app directly on the host. It is useful when Docker is not allowed, or when you want the VNC login helper without a container.

### 1. Prepare the host

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl ca-certificates ufw git
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw --force enable
```

Add swap on a small VPS as shown in the Docker section.

### 2. Install the service

Copy the project checkout to the VPS (anywhere), then:

```bash
cd /path/to/ChatGPT-Free
sudo bash vps/install.sh
```

The installer:

- installs Node.js 22 from NodeSource when no suitable system Node exists;
- installs Chromium and all Playwright Linux libraries (this is the slow step);
- creates the `aigw` system user and `/var/lib/ai-gateway`;
- copies the app to `/opt/ai-gateway`;
- generates `/etc/ai-gateway.env` with a random `AUTH_TOKEN`;
- installs and starts `/etc/systemd/system/ai-gateway.service`;
- waits for `/health`.

It is idempotent: re-running it updates the app and restarts the service while keeping the profile, chats, usage and environment file.

```bash
sudo systemctl status ai-gateway --no-pager
sudo journalctl -u ai-gateway -f
grep '^AUTH_TOKEN=' /etc/ai-gateway.env
```

The service binds `127.0.0.1:3000` by default. Keep it there; the reverse proxy is the public face.

### 3. Review the environment

```bash
sudo nano /etc/ai-gateway.env
sudo systemctl restart ai-gateway
```

Important values:

```dotenv
HOST=127.0.0.1
PORT=3000
AUTH_TOKEN=...                 # generated for you
PROFILE=/var/lib/ai-gateway/profile
CHATS_FILE=/var/lib/ai-gateway/chats.json
SETTINGS_FILE=/var/lib/ai-gateway/settings.json
USAGE_FILE=/var/lib/ai-gateway/usage.json
NO_SANDBOX=1                   # VPS default; 0 enables Chromium sandbox
MAX_PAGES=4
```

The installer defaults `NO_SANDBOX=1` because headless VPS kernels and containers commonly cannot start Chromium's namespace sandbox. It lowers browser isolation. If your host supports unprivileged user namespaces and you want the sandbox, set `0`, restart, and verify with the smoke test; revert if Chromium reports `No usable sandbox`.

### 4. Put Caddy in front (recommended)

On Debian 12 and Ubuntu 24.04, the distribution package is usually sufficient:

```bash
sudo apt install -y caddy
```

If `caddy` is unavailable, use Caddy's official apt repository, then continue.

```bash
# Replace with your DNS name first.
sudo cp vps/Caddyfile.host /etc/caddy/Caddyfile
sudo sed -i 's/gateway.example.com/YOUR_DOMAIN/g' /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
sudo systemctl status caddy --no-pager
```

Caddy obtains and renews the certificate automatically. The config disables proxy buffering so SSE and Ollama NDJSON stream correctly, and uses 660-second proxy timeouts for long generations.

Test:

```bash
curl -fsS https://YOUR_DOMAIN/health
```

### 5. Or use nginx

```bash
sudo apt install -y nginx certbot python3-certbot-nginx
sudo cp vps/nginx.conf /etc/nginx/sites-available/ai-gateway
sudo sed -i 's/gateway.example.com/YOUR_DOMAIN/g' /etc/nginx/sites-available/ai-gateway
sudo ln -sf /etc/nginx/sites-available/ai-gateway /etc/nginx/sites-enabled/ai-gateway
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
sudo certbot --nginx -d YOUR_DOMAIN
```

`nginx.conf` already disables `proxy_buffering` and sets long read/write timeouts. Do not add gzip to API responses; it can delay streaming.

### 6. Sign in with VNC on a headless host

Install the helpers once:

```bash
sudo apt install -y xvfb x11vnc
```

Run:

```bash
sudo bash vps/headed-login.sh
```

The script stops the systemd service, starts Xvfb and `x11vnc` on `127.0.0.1:5900`, and runs a visible browser as `aigw`. On your computer:

```bash
ssh -L 5900:127.0.0.1:5900 user@YOUR_VPS
```

Connect a VNC viewer to `127.0.0.1:5900`, sign in, then press `Ctrl+C` in the server terminal. The script restarts the normal headless service. The profile stays in `/var/lib/ai-gateway/profile`.

VNC is bound to loopback and has no password. Keep it behind the SSH tunnel. Never open 5900 in UFW.

### 7. Service operations

```bash
sudo systemctl status ai-gateway --no-pager
sudo journalctl -u ai-gateway -f
sudo systemctl restart ai-gateway
sudo systemctl stop ai-gateway
sudo systemctl start ai-gateway
sudo systemctl disable --now ai-gateway
```

Check the gateway locally:

```bash
curl -fsS http://127.0.0.1:3000/health
```

Run the smoke test from the app directory:

```bash
TOKEN="$(sudo sed -n 's/^AUTH_TOKEN=//p' /etc/ai-gateway.env)"
AUTH_TOKEN="$TOKEN" node /opt/ai-gateway/vps/smoke.js http://127.0.0.1:3000
```

### 8. Update

```bash
cd /path/to/new/ChatGPT-Free
sudo bash vps/backup-host.sh
sudo bash vps/install.sh
```

The installer copies the new app over `/opt/ai-gateway`, keeps `/etc/ai-gateway.env` and `/var/lib/ai-gateway`, reinstalls dependencies, and restarts the unit. Re-running is safe.

### 9. Back up and restore

```bash
sudo bash vps/backup-host.sh
```

Archives go to `/var/backups/ai-gateway` and include the data directory plus `/etc/ai-gateway.env`. They are mode `0600`; copy them off the host.

```bash
sudo bash vps/restore-host.sh /var/backups/ai-gateway/ai-gateway-host-....tar.gz
```

Type `RESTORE`. The script validates the archive and confirms every member stays inside the data directory or is the expected env file, stops the service, moves the current data aside, extracts, fixes ownership and starts the service. A failed extraction rolls the old data back.

### 10. Uninstall

```bash
# Remove the app, unit and env; keep profile, chats and usage
sudo bash vps/uninstall.sh

# Also delete data and the service user
sudo bash vps/uninstall.sh --purge
```

Caddy/nginx configuration is intentionally left behind. Remove it manually if the host has no other purpose.

---

## Configuration for a VPS

These are the values that matter most on a server. The full reference is in the main [README](../README.md#configuration).

| Variable | Docker default | systemd default | Notes |
| --- | --- | --- | --- |
| `HOST` | `0.0.0.0` (inside container) | `127.0.0.1` | Keep the container unpublished; proxy to Caddy |
| `PORT` | `3000` | `3000` | Internal port |
| `AUTH_TOKEN` | required by Compose | generated by installer | Long random value; rotate if leaked |
| `DOMAIN` | `gateway.example.com` | — | Compose/Caddy only; set a real name |
| `PROFILE` | `/data/profile` | `/var/lib/ai-gateway/profile` | Login cookies live here |
| `NO_SANDBOX` | `1` | `1` | VPS default; set `0` only if the host supports Chromium's namespace sandbox |
| `MAX_PAGES` | `4` | `4` | Lower to 2 on a 2 GB VPS |
| `TIMEOUT` | `300000` | `300000` | Upstream reply timeout (ms) |
| `RATE_LIMIT_RETRIES` | `3` | `3` | Empty-reply retries |
| `API_SESSION_CAP` | `500` | `500` | Retained response/session records |
| `CORS_ALLOW` | `0` | `0` | Leave off unless a browser app needs it |
| `VERBOSE` | `0` | `0` | Keep logs quiet in production |

Resource tuning:

- **2 GB VPS:** keep `MAX_PAGES=2` and add 1–2 GB swap. Avoid parallel API clients.
- **4 GB VPS:** `MAX_PAGES=4` is comfortable for one person.
- **8 GB+:** raise `MAX_PAGES` only if you really need many live conversations. Chromium tabs are not free.
- Long conversations grow the profile and stores. Back up and prune old chats from the UI if needed.

---

## Operations

### Health and monitoring

- Public liveness: `GET /health` (no auth) returns `ok`, model list and API capabilities. It stays HTTP 200 while the browser starts; use the smoke test for readiness.
- Detailed status: `GET /api/status` (auth required) shows queue depth, jobs, uptime and driver state.
- Docker healthcheck: `docker inspect --format '{{json .State.Health}}' ai-gateway`.
- systemd: `systemctl is-active ai-gateway` and `systemctl status ai-gateway`.
- Point an uptime monitor at `https://YOUR_DOMAIN/health` if you want alerts. Do not monitor by sending chat messages; that consumes upstream quota.

### Token rotation

```bash
# Docker
cd /opt/ai-gateway/vps
sed -i "s|^AUTH_TOKEN=.*|AUTH_TOKEN=$(openssl rand -hex 32)|" .env
docker compose up -d gateway

# systemd
sudo sed -i "s|^AUTH_TOKEN=.*|AUTH_TOKEN=$(openssl rand -hex 32)|" /etc/ai-gateway.env
sudo systemctl restart ai-gateway
```

Every client and the UI must use the new token. Old tokens fail with 401 immediately.

### Browser restart

If the page wedges after an upstream change:

```bash
# Docker
docker compose restart gateway

# systemd
sudo systemctl restart ai-gateway
```

The profile and chats survive. The API also exposes `POST /api/restart-browser` and `POST /api/reset-session` (the latter clears cookies) for authenticated clients.

### Log rotation and disk

- Docker: container logs are capped at 10 MB × 3 by Compose. Images and build cache are the usual disk hog: `docker system df`, then prune old images/build cache deliberately.
- systemd: logs go to journald. `sudo journalctl --vacuum-size=200M` reclaims space.
- The Chromium profile grows slowly. Exclude old backups when copying to a small disk.
- `backup.sh` / `backup-host.sh` keep two weeks of local daily archives. Copy them offsite and prune sooner on small disks.

### DNS and certificates

- Create an A record for the VPS IPv4. Add AAAA only if IPv6 is actually reachable.
- Keep Cloudflare proxying off until the origin certificate works, or use a DNS-01 setup.
- Port 80 must be reachable for the first HTTP-01 challenge. Do not block it.
- If you hit Let's Encrypt rate limits, test with `DOMAIN=:80` locally, fix DNS, then switch back.

### Existing Caddy/nginx

Both provided configs assume the gateway is on `127.0.0.1:3000`. If you change `PORT`, update the upstream address. Reload the proxy after editing:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
sudo nginx -t && sudo systemctl reload nginx
```

Do not put a caching CDN or a buffering proxy in front of the API. SSE and Ollama NDJSON depend on unbuffered responses.

---

## Troubleshooting

### Caddy returns 502

The gateway is not answering on `127.0.0.1:3000`.

```bash
# Docker
docker compose ps
docker compose logs --tail=120 gateway

# systemd
systemctl status ai-gateway --no-pager
journalctl -u ai-gateway -n 120 --no-pager
```

Common causes: Chromium failed to start, the port in the proxy does not match `PORT`, or the container is still initializing. The Docker healthcheck has a 120-second start period.

### Certificate issuance fails

- DNS does not point at this VPS yet, or only AAAA exists and IPv6 is broken.
- Port 80 is blocked by the provider firewall or UFW.
- Cloudflare proxy is on; switch to DNS-only for the challenge.
- You left `DOMAIN=gateway.example.com`; fix `.env` and recreate Caddy.

Check `docker compose logs caddy` or `journalctl -u caddy`. Let's Encrypt has rate limits; do not repeatedly retry with a broken name.

### Chromium cannot start

Symptoms: `browser-launch-failed`, `No usable sandbox`, exit code 127, or missing `.so` errors.

```bash
# Docker: rebuild so the image's browser and libraries match
docker compose build --no-cache gateway

# systemd: reinstall browser dependencies
cd /opt/ai-gateway
sudo PLAYWRIGHT_BROWSERS_PATH=/opt/ai-gateway/.playwright \
  npx playwright install --with-deps chromium
```

The VPS templates already default `NO_SANDBOX=1`. If you enabled the sandbox with `NO_SANDBOX=0` and Chromium reports `No usable sandbox`, set it back to `1` and restart. Disabling the sandbox weakens browser isolation; use it deliberately.

### Out of memory / browser tab crashes

Chromium is killed by the OOM killer on small VPSes. Add swap, lower `MAX_PAGES`, close old chats, and avoid parallel API requests. `Target page, context or browser has been closed` in the logs usually means memory pressure or a crashed renderer.

### `empty_reply` or login walls

The upstream is rate-limiting a guest session or wants a login. This is not a proxy bug. Retry with backoff, or use the VNC login flow. Datacenter IPs are challenged more often than home connections. The gateway surfaces the upstream limit; it does not bypass it.

### 401 from every client

- Check `AUTH_TOKEN` is set identically in `.env` / `/etc/ai-gateway.env` and the client.
- Send `Authorization: Bearer TOKEN` or `x-api-key: TOKEN`.
- If the token contains shell-special characters, quote it.
- After rotating the token, update clients and the UI.

### Streaming stops or arrives all at once

- Caddy: keep `flush_interval -1` and the long transport timeouts.
- nginx: keep `proxy_buffering off`, `proxy_cache off` and `chunked_transfer_encoding on`.
- Do not enable gzip for `text/event-stream` or NDJSON.
- Check for a CDN or load balancer that buffers responses.

### Docker build fails

- Out of disk: `df -h`, `docker system df`, remove old images.
- Out of memory during Chromium install: add swap, retry.
- Network flake while downloading Playwright: rerun `docker compose build gateway`.
- `FROM ai-gateway:local` error when building the login image: build the normal gateway first.

### Permission errors on `/data`

The named volume is initialized with the image's `node` user. If you switched to a bind mount, `chown -R 1000:1000 ./data` (matching the container user) or use the named volume. Do not run the container as root to work around permissions.

### Profile is locked or the login keeps resetting

Only one process may use a profile at a time. Stop the gateway before the headed-login container, and never start two gateways against the same volume. If the profile is corrupt, back it up, delete it, and sign in again.

### `ai-gateway` service restarts forever

```bash
journalctl -u ai-gateway -n 200 --no-pager
sudo systemctl status ai-gateway --no-pager
```

Check the `ExecStart` path in `/etc/systemd/system/ai-gateway.service` points at the Node binary the installer found. The installer renders it automatically; if you move Node later, re-run the installer or edit the unit and `systemctl daemon-reload`.

---

## Security checklist

- [ ] `AUTH_TOKEN` is long, random and not the example value.
- [ ] HTTPS is working; HTTP redirects to HTTPS.
- [ ] UFW allows only SSH, 80 and 443. VNC and port 3000 are not public.
- [ ] SSH uses keys; password authentication and root login are disabled.
- [ ] Docker's published ports are only 80/443; the gateway port is internal.
- [ ] `CORS_ALLOW=0` unless a specific browser app needs cross-origin access.
- [ ] `.env`, `profile/`, `chats.json`, `settings.json` and backups are not in a public repo.
- [ ] Backups are copied offsite and encrypted at rest.
- [ ] The VPS and Docker images are updated regularly.
- [ ] You understand this is a single-user tool, not a multi-tenant API.
- [ ] You are allowed to use the driven site this way under its terms and your account.

Optional hardening:

```bash
# SSH: key-only login (verify your key works before disconnecting!)
sudo sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication no/' /etc/ssh/sshd_config
sudo sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config
sudo systemctl restart ssh

# Basic brute-force protection
sudo apt install -y fail2ban
sudo systemctl enable --now fail2ban
```

Do not install a public rate limiter and assume it replaces authentication. The gateway has no per-user accounting; the token is the boundary.

---

## Limitations on a VPS

- **Datacenter IPs are challenged more often.** Guest mode may be unusable from some providers. Signed-in mode is more reliable but still subject to upstream limits.
- **One profile, one instance.** Do not scale this service horizontally against the same volume. Separate instances need separate profiles, ports and tokens.
- **The browser is the bottleneck.** Requests serialize through one browser context; this is not a high-throughput API.
- **Tool calling is emulated.** Reliability depends on the upstream model following the prompt protocol.
- **Token counts are estimates.** They are useful for compaction and trends, not billing.
- **No embeddings, audio or image generation.**
- **The upstream can change at any time.** Selectors may need maintenance after a site update.
- **No SLA or warranty.** Back up; expect occasional empty replies and re-login prompts.

---

## Files in this folder

| File | Purpose |
| --- | --- |
| `Dockerfile` | Multi-step gateway image with Chromium and Linux dependencies |
| `docker-compose.yml` | Gateway + Caddy stack, healthcheck, persistent volume |
| `docker-compose.login.yml` | Optional headed-login overlay and VNC port |
| `Dockerfile.login` | Adds Xvfb/x11vnc on top of the gateway image |
| `login-entrypoint.sh` | Starts Xvfb, VNC and the gateway for login |
| `.env.example` | Compose environment template |
| `Caddyfile` | Caddy config for the Compose stack (`{$DOMAIN}`) |
| `Caddyfile.host` | Caddy config for a bare-metal install |
| `nginx.conf` | nginx + certbot server block |
| `docker-compose.host-proxy.yml` | Publishes the gateway on host loopback for an external proxy |
| `ai-gateway.service` | systemd unit template (rendered by the installer) |
| `ai-gateway.env.example` | systemd environment template |
| `install.sh` | Debian/Ubuntu bare-metal installer |
| `headed-login.sh` | Xvfb + x11vnc login helper for systemd |
| `update.sh` | Rebuild and roll out the Docker stack |
| `backup.sh` / `restore.sh` | Docker volume backup and restore |
| `backup-host.sh` / `restore-host.sh` | Bare-metal data + env backup and restore |
| `uninstall.sh` | Remove the systemd install (optional `--purge`) |
| `preflight.sh` | Validate `.env` and the Compose file before starting |
| `smoke.js` | Zero-dependency post-deploy health/API check |

---

## Quick reference

```bash
# Docker
cd /opt/ai-gateway/vps
docker compose ps
docker compose logs -f gateway
docker compose exec gateway node vps/smoke.js
docker compose restart gateway
bash backup.sh
bash update.sh

# systemd
sudo systemctl status ai-gateway --no-pager
sudo journalctl -u ai-gateway -f
AUTH_TOKEN=... node /opt/ai-gateway/vps/smoke.js
sudo systemctl restart ai-gateway
sudo bash vps/backup-host.sh

# Both
curl -fsS https://YOUR_DOMAIN/health
curl -fsS https://YOUR_DOMAIN/v1/models \
  -H "Authorization: Bearer $AUTH_TOKEN"
```

For the API surface, client recipes and local development, see the main [README](../README.md).
