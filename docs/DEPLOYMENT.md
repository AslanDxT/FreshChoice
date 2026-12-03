# Deployment on your own server

The stack runs with Docker Compose: PostgreSQL, the app (API + PWA), a nightly backup job and
`cloudflared`. **No port is published on the server.** The only way in from the internet is the
outbound Cloudflare Tunnel, which also provides HTTPS.

> Not verified in the build environment: Docker was not available where this release was built,
> so the image build and the Compose stack have not been run yet. Follow the checks in step 9 on
> first install, and report anything that fails.

## 1. Server requirements

* 64-bit Linux (Debian/Ubuntu recommended), 2 CPU cores, 2 GB RAM, 20 GB disk.
* Docker Engine 24+ with the Compose plugin (`docker compose version`).
* `openssl` (for generating secrets).
* A domain whose DNS is managed by Cloudflare.
* Outbound internet access on port 443 (no inbound ports needed). Keep the host firewall closed
  for inbound traffic except SSH.

## 2. Get the code onto the server

Copy the project folder to the server, for example `/opt/fresh-choice`, then:

```
cd /opt/fresh-choice
```

## 3. Database secrets

```
sh deploy/init-secrets.sh
```

This creates `secrets/postgres_password.txt` (random) and `secrets/database_url.txt`
(`postgres://freshchoice:<password>@db:5432/freshchoice`), readable only by the owner. The
PostgreSQL container has no published port and is reachable only by the app and backup
containers on the private Docker network.

## 4. Environment variables

```
cp .env.example .env
```

Edit `.env`:

| Variable | Value |
|---|---|
| `PUBLIC_ORIGIN` | Your app address, exactly as users open it, e.g. `https://rooster.yourdomain.nl`. Used for CSRF/origin checks and email links. |
| `SETUP_TOKEN` | `openssl rand -base64 32`. Enables the one-time browser setup. Remove after setup. |
| `CLOUDFLARE_TUNNEL_TOKEN` | From step 5. |
| `TRUST_PROXY` | Keep `uniquelocal` (trust only the private Docker network where cloudflared runs). |
| `SMTP_*` | Optional, for password reset and email verification. Without SMTP, managers reset passwords by issuing a temporary password. |
| `BACKUP_KEEP_DAYS` | Days of nightly backups to keep (default 14). |
| `CLOUDFLARED_VERSION` | Optional: pin cloudflared to a release (recommended once running). |

`.env`, `secrets/` and `backups/` are excluded from version control (`.gitignore`) and from the
Docker build context (`.dockerignore`).

## 5. Cloudflare Tunnel and HTTPS

1. In the Cloudflare dashboard open **Zero Trust → Networks → Tunnels → Create a tunnel**.
2. Choose **Cloudflared**, name it (e.g. `fresh-choice`), and pick **Docker** as the environment.
   Copy the token from the shown `docker run … --token <TOKEN>` command into
   `CLOUDFLARE_TUNNEL_TOKEN` in `.env`. Do not run that command; Compose runs cloudflared for you.
3. Under **Public hostnames → Add a public hostname**:
   * Subdomain: e.g. `rooster`; Domain: your domain.
   * Service type: **HTTP**; URL: **`app:3000`** (the Compose service name, reachable inside the Docker network).
4. Save. Cloudflare creates the DNS record and an edge certificate automatically; traffic between
   Cloudflare and cloudflared is encrypted by the tunnel.
5. In **SSL/TLS → Edge Certificates**, turn on **Always Use HTTPS** and set **Minimum TLS
   Version** to 1.2 or higher.
6. Recommended: add a **Cache Rule** that bypasses the cache for `/api/*` (the app already sends
   `Cache-Control: no-store` there), and optionally a Cloudflare **Access** policy in front of the
   app for an extra login layer for administrators.

The live-update stream (`/api/events`) sends a heartbeat every 25 seconds, so Cloudflare keeps the
connection open.

## 6. Start

```
docker compose build
docker compose up -d
docker compose ps
docker compose logs -f app
```

On start the app applies database migrations automatically, then logs that no accounts exist yet.

## 7. Create the first administrator

**Option A, in the browser (recommended):** open `https://rooster.yourdomain.nl`. The setup page
asks for the `SETUP_TOKEN`, your administrator account and your three branches (minimum staff per
shift and expected headcount are pre-filled from the requirements: 10/60 for the large branch,
6/30 for the smaller ones), plus optional starter skills. After setup:

```
# remove SETUP_TOKEN from .env, then:
docker compose up -d app
```

**Option B, on the command line:** leave `SETUP_TOKEN` empty and run

```
docker compose exec app node server/dist/src/cli/create-admin.js
```

It asks for login ID, name, optional email and password (hidden input) and refuses to run if any
account already exists. Then sign in and add branches under **Branches**.

Next steps in the app: Branches → staffing requirements (role minimums such as cashiers and bakery),
Rules & settings → review the scheduling policy and the legal warnings, Employees → create the three
branch managers and the staff.

## 8. Migrations

Migrations run automatically on every start (set `MIGRATE_ON_START=false` to disable). To run them
by hand:

```
docker compose exec app node server/dist/src/cli/migrate.js
```

Migrations are forward-only; see [DATABASE.md § Rollback strategy](DATABASE.md#rollback-strategy).

## 9. First-install checks

* `docker compose ps` shows all four services running and `app` as healthy.
* `docker compose exec app node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>r.json()).then(console.log)"` prints `{ status: 'ok' }`.
* The public address loads over HTTPS and shows the setup or sign-in page.
* `curl -sI https://rooster.yourdomain.nl/ | grep -i content-security-policy` shows the CSP header.
* From another machine, the server exposes no ports for 3000 or 5432 (`ss -ltnp` on the server
  shows neither listening on a public interface).
* Install the PWA from a phone (Add to Home Screen / Install app) and sign in.
* Run a manual backup (step 10) and check a file appears in `backups/`.

## 10. Backups and restore

* The `backup` service writes `backups/freshchoice-YYYYmmdd-HHMMSS.dump` every night at 02:30 UTC,
  checks that the archive can be read, and deletes backups older than `BACKUP_KEEP_DAYS`.
* Manual backup at any time:

  ```
  docker compose exec backup sh /usr/local/bin/backup.sh
  ```

* **Copy backups off the server** (another disk, NAS or encrypted cloud storage). A backup on the
  same disk does not protect against disk failure. Backups contain personal data: store them encrypted.
* Restore (replaces all current data; asks you to type RESTORE):

  ```
  sh deploy/restore.sh backups/freshchoice-YYYYmmdd-HHMMSS.dump
  ```

* Test a restore regularly, for example on a separate test machine with a copy of the stack.

## 11. Updating safely

```
docker compose exec backup sh /usr/local/bin/backup.sh     # 1. fresh backup
# 2. replace the project files with the new release (keep .env, secrets/, backups/)
docker compose build app                                    # 3. build the new image
docker compose up -d app                                    # 4. restart; migrations run
docker compose logs -f app                                  # 5. watch for errors
```

Users see a "new version available" banner in the app and reload when ready. To roll back, restore
the backup from step 1 and start the previous release.

## 12. Logs and monitoring

* App logs are JSON (`docker compose logs app`), rotated by Docker (10 MB × 5 files per service).
  Credentials, cookies and tokens are redacted.
* Health check: `GET /api/health` (used by Docker; returns 503 when the database is unreachable).
* Security events and the audit trail are in the app under Rules & settings → Audit log.
* Dependencies: run `npm audit --omit=dev` before each release.
