# Deploying Freshbos with Docker on a VPS

Run Freshbos on any Linux server (DigitalOcean, Hetzner, Vultr, Linode, OVH, Scaleway, AWS Lightsail, or your own machine) with Docker Compose and no Cloudflare account.

## How it is laid out

- **App (`freshbos`):** runs Freshbos on Node.js (`scripts/node-server.mjs`), serving both the web app and `/api/*`. Run a **single replica only** — SQLite does not support multiple writer containers on the same database file.
- **Database and uploaded files:** stored in a single Docker volume (`freshbos_data`, mounted at `/data`). SQLite lives at `/data/freshbos.sqlite` and uploaded receipts, logos and attachments live under `/data/files/`. Schema migrations run automatically when the container starts, after saving a pre-migration SQLite snapshot next to the database so `/recovery` can roll back a failed update.
- **HTTPS reverse proxy (`caddy`):** listens on ports 80 and 443, automatically obtains and renews a Let's Encrypt TLS certificate for your domain, and forwards traffic to `freshbos:3000`.
- **Background jobs:** recurring invoices, recurring expenses, reminders, late fees, notification emails, webhooks and FreshBooks imports run automatically inside the app container.

Cloudflare-only features (Cloudflare Email Service, Cloudflare Email Routing for emailed-in receipts, Cloudflare Workers AI, and Cloudflare's 30-day Durable Object PITR) are not used on Docker. Use SMTP, Resend or Postmark for email; OpenAI, Gemini or OpenRouter for AI categorization; and the backup steps below for backups.

## 1. Create a server and point your domain

You need:

- **OS:** Ubuntu 24.04 LTS or newer (used in the commands below), or another current Linux distribution with Docker support.
- **Resources:** at least **2 GB of RAM** (recommended so the image builds smoothly; on a 1 GB server, add a 2 GB swap file first).
- **Network and access:** a public IPv4 address, SSH access, and a domain you control.

Steps:

1. Create a server in your provider's dashboard with a current Linux distribution and a plan with at least **2 GB of RAM**.
2. Add your SSH key (or set a login password) and create the server.
3. Note its public IPv4 address.
4. At your DNS provider, create an **A** record pointing your domain (for example, `books.example.com`) to that IPv4 address. If the domain already has an **AAAA** (IPv6) record pointing somewhere else, remove it or update it to your server's IPv6 address — a stale AAAA record causes Let's Encrypt certificate verification to fail. Note that if you enable IPv6 and Docker forwards it through its userland proxy, IPv6 visitors may reach Caddy with the Docker bridge gateway address and share one rate-limit bucket. Wait a minute for DNS to update.

## 2. Connect and install prerequisites and Docker

Open a terminal on your computer and connect to the server (replace `203.0.113.10` with your server's IP):

```sh
ssh root@203.0.113.10
```

If your provider gives you a non-root user (such as `ubuntu` or `debian`) instead of `root`, connect as that user and run `sudo -i` before running the commands below.

On Ubuntu/Debian, install the packages used below (`git`, `ca-certificates`, `curl`, and `nano`), allow SSH, HTTP and HTTPS through the host firewall, then install Docker and the Compose plugin (on other Linux distributions, install the same packages and allow TCP 22, 80, 443 and UDP 443 with your distribution's package manager and firewall):

```sh
apt-get update && apt-get install -y git ca-certificates curl nano

ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw --force enable

curl -fsSL https://get.docker.com | sh
docker compose version
```

## 3. Clone Freshbos

```sh
git clone https://github.com/wesbos/freshbos.git /opt/freshbos
cd /opt/freshbos
```

## 4. Configure `.env`

Copy the example file and generate your keys:

```sh
cp .env.example .env
openssl rand -base64 32   # copy this for SETTINGS_ENCRYPTION_KEY
openssl rand -hex 16      # copy this for SETUP_TOKEN
```

Open `.env` in `nano`:

```sh
nano .env
```

Fill in these four lines (replace `books.example.com` with your own domain and paste the two generated secrets):

```env
FRESHBOS_DOMAIN=books.example.com
APP_URL=https://books.example.com
SETTINGS_ENCRYPTION_KEY=<paste the 32-byte base64 key here>
SETUP_TOKEN=<paste the 16-byte hex token here>
```

Keep a copy of `SETTINGS_ENCRYPTION_KEY` in your password manager. You need the same key to read encrypted Settings secrets after a restore.

Save and exit (`Ctrl+O`, `Enter`, `Ctrl+X` in `nano`). Restrict permissions on `.env`:

```sh
chmod 600 .env
```

All other settings (email, Stripe, PayPal, Plaid) are optional and can be added to `.env` or configured in the app under **Settings**. See [configuration.md](configuration.md) for the full list of variables.

### Email over SMTP

Freshbos connects directly to your SMTP server over TLS (port 465) or STARTTLS (port 587). Configure SMTP either in **Settings → Email** or in `.env`:

```env
EMAIL_PROVIDER=smtp
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=mailer
SMTP_PASS=your-smtp-password
EMAIL_FROM=billing@example.com
```

HTTP providers (`EMAIL_PROVIDER=resend` or `EMAIL_PROVIDER=postmark` with `EMAIL_API_KEY`) also work the same way as on Cloudflare.

## 5. Start Freshbos

Build the image (passing the current git commit so `/api/health` and recovery holds can identify the build) and start both containers in the background:

```sh
FRESHBOS_COMMIT=$(git rev-parse --short HEAD) docker compose up -d --build
```

Check that both containers are running and healthy:

```sh
docker compose ps
```

Caddy automatically obtains a TLS certificate for `FRESHBOS_DOMAIN` on first start. If HTTPS does not load after a minute, inspect the logs:

```sh
docker compose logs caddy
docker compose logs freshbos
```

## 6. Complete first-run setup

Open `https://books.example.com` (your domain) in a browser:

1. Enter the `SETUP_TOKEN` you placed in `.env`.
   If you left `SETUP_TOKEN` blank, Freshbos prints a one-time setup code to its log—run `docker compose logs freshbos` and copy the code.
2. Enter your business details and create the owner account.

After setup finishes, the wizard is disabled and you are signed in.

## Backups

### Full backup of the data volume (database and uploaded files)

Uploaded receipts, logos and attachments live on disk in `/data/files/` inside the `freshbos_data` Docker volume, alongside `/data/freshbos.sqlite`. Archiving the volume is the complete backup (database and uploaded files together).

Using `docker compose run` automatically mounts your Compose project's `freshbos_data` volume (no hard-coded volume name):

```sh
cd /opt/freshbos
mkdir -p backups
docker compose stop freshbos
docker compose run --rm --no-deps --user 0 --entrypoint sh \
  -v "$(pwd)/backups:/backup" \
  freshbos -c 'tar czf "/backup/freshbos-data-$(date +%Y%m%d-%H%M%S).tar.gz" --exclude="./.restore-old-*" --exclude="./.restore-staging-*" -C /data .' </dev/null
docker compose start freshbos
```

`</dev/null` keeps `docker compose run` from reading the rest of a pasted block, so `docker compose start freshbos` still runs.

Copy the archive off the server (for example with `scp` or `rclone`) so a lost server does not take your backups with it. Your provider's snapshot or backup feature, if it has one, does not replace copying the archive off the server.

### Database-only SQL export (**Settings → Backups** or local CLI)

You can download or restore `database.sql` directly in the web app under **Settings → Backups**.

`database.sql` contains **database rows only** — it does **not** include uploaded files stored on disk in `/data/files/`. Use the volume archive above to back up uploaded files alongside the database.

If you prefer the CLI (`pnpm run backup` and `pnpm run restore`), run those commands **from your own computer** (in a local Freshbos checkout after `pnpm install`) against `https://<your-domain>` — the VPS setup above does not install Node or `pnpm` on the server. Set `ADMIN_SEED_TOKEN` in `.env` on the server (at least 16 characters, e.g. `openssl rand -hex 32`), restart Freshbos (`docker compose up -d`), and then run from your local machine:

```sh
ADMIN_SEED_TOKEN=<your token> pnpm run backup --url https://books.example.com --dest ./backups
```

This writes `backups/freshbos-<timestamp>/database.sql` and `manifest.json`. Keep `database.sql` private: it holds password hashes, bank credentials and Settings secrets. Note that the `download-files.sh` script it also generates uses `cf r2 objects get` and is for Cloudflare R2 installs only; it cannot download files from a Docker volume.

### Restoring a backup

To restore a full volume archive (database and uploaded files) without deleting your current data:

- Set `ARCHIVE` to the **bare file name** exactly as `ls backups` prints it (for example `freshbos-data-20261218-120000.tar.gz`, not `backups/...`).
- Make sure the `/data` volume has **free space at least equal to the archive's unpacked size** (extraction happens into a temporary staging folder on `/data`, and your previous data is kept in `/data/.restore-old-<timestamp>` until you remove it yourself).

```sh
cd /opt/freshbos
ls backups
docker compose stop freshbos
docker compose run --rm --no-deps --user 0 --entrypoint sh \
  -v "$(pwd)/backups:/backup:ro" \
  -e ARCHIVE=<archive-filename>.tar.gz \
  freshbos -c '
    set -eu
    [ -f "/backup/$ARCHIVE" ] || { echo "Archive not found: /backup/$ARCHIVE" >&2; exit 1; }
    TS=$(date +%s)
    STAGE=$(mktemp -d "/data/.restore-staging-$TS-XXXXXX")
    tar xzf "/backup/$ARCHIVE" -C "$STAGE"
    if [ ! -f "$STAGE/freshbos.sqlite" ]; then
      echo "Archive does not contain freshbos.sqlite at its root; /data was not changed. Staging left at $STAGE" >&2
      exit 1
    fi
    OLD=$(mktemp -d "/data/.restore-old-$TS-XXXXXX")
    for item in /data/* /data/.[!.]* /data/..?*; do
      [ -e "$item" ] || continue
      case "$item" in
        "$STAGE"|"$OLD"|/data/.restore-old-*|/data/.restore-staging-*) continue ;;
      esac
      mv "$item" "$OLD/"
    done
    for item in "$STAGE"/* "$STAGE"/.[!.]* "$STAGE"/..?*; do
      [ -e "$item" ] || continue
      case "$item" in
        "$STAGE"/.restore-old-*|"$STAGE"/.restore-staging-*) continue ;;
      esac
      mv "$item" /data/
    done
    if ! rmdir "$STAGE" 2>/dev/null; then
      echo "Skipped archived restore folders left at $STAGE"
    fi
    chown -R node:node /data
    echo "Restored $ARCHIVE. Previous data kept at $OLD"
  ' </dev/null
docker compose start freshbos
```

This checks that `$STAGE/freshbos.sqlite` exists before touching `/data`, keeps your previous data in `/data/.restore-old-<timestamp>-<id>`, skips any `.restore-old-*` or `.restore-staging-*` folders that may exist in older archives, and never removes an existing `.restore-old-*` directory if a run is interrupted and retried.

Once Freshbos starts and you have verified your data, list the leftover restore folders (they are private, mode `0700`; use `--user 0` to inspect or delete them):

```sh
docker compose run --rm --no-deps --user 0 --entrypoint sh freshbos \
  -c 'ls -ld /data/.restore-old-* /data/.restore-staging-* 2>/dev/null || true' </dev/null
```

Then open a `--user 0` shell in the volume (`docker compose run --rm --no-deps --user 0 --entrypoint sh freshbos`) to inspect them, and carefully delete only the specific `/data/.restore-old-...` or `/data/.restore-staging-...` directory by its exact name to reclaim disk space.

To restore a database-only `database.sql` export, use **Settings → Backups** in the web app, or run `pnpm run restore` **from your own computer** (local checkout after `pnpm install`) against your running server (this replaces database rows, leaves existing `/data/files/` untouched, and signs everyone out):

```sh
ADMIN_SEED_TOKEN=<your token> pnpm run restore \
  --url https://books.example.com \
  --file backups/freshbos-<timestamp>/database.sql \
  --yes
```

If you are restoring onto a new server, put the original `SETTINGS_ENCRYPTION_KEY` in `.env` so Freshbos can decrypt saved Settings secrets.

## Updating

Back up first, then pull the latest changes and rebuild with the new commit SHA:

```sh
cd /opt/freshbos
git pull
FRESHBOS_COMMIT=$(git rev-parse --short HEAD) docker compose up -d --build
```

Database migrations run automatically on startup. Before running pending migrations on an existing database, Freshbos saves a consistent SQLite snapshot next to `/data/freshbos.sqlite` using SQLite's backup API (and prunes snapshots older than 30 days on startup). On very large databases, the pre-migration snapshot and migration can take longer than the 60-second healthcheck `start_period`; if startup times out during an upgrade, raise `healthcheck.start_period` in `docker-compose.yml`. If a migration fails, Freshbos enters recovery mode while keeping `/api/health` responding so Caddy stays up and you can open `https://<your-domain>/recovery` with your `SETUP_TOKEN` (or the one-time code from `docker compose logs freshbos`) to inspect the error and restore the pre-migration snapshot, then roll back the container to the previous commit:

```sh
git checkout <previous-commit> && FRESHBOS_COMMIT=$(git rev-parse --short HEAD) docker compose up -d --build
```

## Provider notes

- **Cloud firewalls and security groups:** If your host puts a network firewall or security group in front of servers, allow inbound TCP ports **22** (SSH), **80** (HTTP / Let's Encrypt), **443** (HTTPS), and UDP port **443** (HTTP/3). The host `ufw` rules in step 2 are separate and do not open ports at the provider firewall.
- **Outbound email ports:** Some hosts block outbound mail ports (port 25, and sometimes port 465) on new accounts. Check your host's policy, use port **587** (STARTTLS) for SMTP, or use an HTTP email API provider (`EMAIL_PROVIDER=resend` or `EMAIL_PROVIDER=postmark`) instead of SMTP.
- **IPv6:** Some hosts give servers an IPv6 address by default. Keep your domain's **AAAA** record aligned with the server (or remove stale AAAA records) so Let's Encrypt verification succeeds — see the AAAA note in [step 1](#1-create-a-server-and-point-your-domain).

## Running directly with Node.js (without Docker)

Needs Node.js 22.23+ and pnpm 11.28.4+.

```sh
pnpm install
pnpm run build:node
FRESHBOS_DATA_DIR=./data PORT=3000 pnpm run start:node
```

Open `http://localhost:3000`. Put a reverse proxy (Caddy, nginx, or similar) in front of it for HTTPS in production, and set `APP_URL`, `SETTINGS_ENCRYPTION_KEY`, and `TRUSTED_PROXIES` in the environment.

`TRUSTED_PROXIES` is **required** whenever a TLS reverse proxy other than the bundled Compose Caddy sits in front of Freshbos (whether on bare Node or in front of Docker). By default, standalone Node sets `TRUSTED_PROXIES=none` and ignores `X-Forwarded-Proto`, `X-Forwarded-Host`, and `X-Forwarded-For` from every peer — if `ENVIRONMENT=production` and `APP_URL` is `https://...` while `TRUSTED_PROXIES=none`, the app builds `http://` request origins and sign-in fails with HTTP **500** (`MCP resource URL must use HTTPS`). Set `TRUSTED_PROXIES=loopback` (when your proxy connects over `127.0.0.1`/`::1`), `private` (on an isolated private container network), or your proxy's exact IP/CIDR so Freshbos trusts forwarded headers only from your proxy and uses the rightmost untrusted client IP.
