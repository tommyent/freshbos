# Deploying Freshbos with Docker on a VPS

Run Freshbos on any Linux server (DigitalOcean, Hetzner, Linode, Vultr, or your own machine) with Docker Compose and no Cloudflare account.

## How it is laid out

- **App (`freshbos`):** runs Freshbos on Node.js (`scripts/node-server.mjs`), serving both the web app and `/api/*`. Run a **single replica only** — SQLite does not support multiple writer containers on the same database file.
- **Database and uploaded files:** stored in a single Docker volume (`freshbos_data`, mounted at `/data`). SQLite lives at `/data/freshbos.sqlite` and uploaded receipts, logos and attachments live under `/data/files/`. Schema migrations run automatically when the container starts, after saving a pre-migration SQLite snapshot next to the database so `/recovery` can roll back a failed update.
- **HTTPS reverse proxy (`caddy`):** listens on ports 80 and 443, automatically obtains and renews a Let's Encrypt TLS certificate for your domain, and forwards traffic to `freshbos:3000`.
- **Background jobs:** recurring invoices, recurring expenses, reminders, late fees, notification emails, webhooks and FreshBooks imports run automatically inside the app container.

Cloudflare-only features (Cloudflare Email Service, Cloudflare Email Routing for emailed-in receipts, Cloudflare Workers AI, and Cloudflare's 30-day Durable Object PITR) are not used on Docker. Use SMTP, Resend or Postmark for email; OpenAI, Gemini or OpenRouter for AI categorization; and the backup steps below for backups.

## 1. Create a server and point your domain

These steps use a **DigitalOcean Droplet** as an example; any Ubuntu 24.04 server works the same way.

1. In DigitalOcean, click **Create → Droplets**.
2. Choose **Ubuntu 24.04 LTS**.
3. Pick a plan with at least **2 GB of RAM** (recommended so the image builds smoothly; on a 1 GB droplet, add a 2 GB swap file first).
4. Add your SSH key (or set a root password) and click **Create Droplet**.
5. Copy the droplet's public IPv4 address.
6. At your DNS provider, create an **A** record pointing your domain (for example, `books.example.com`) to that IPv4 address. If the domain already has an **AAAA** (IPv6) record pointing somewhere else, remove it or update it to your droplet's IPv6 address — a stale AAAA record causes Let's Encrypt certificate verification to fail. Wait a minute for DNS to update.

## 2. Connect and install prerequisites and Docker

Open a terminal on your computer and connect to the droplet (replace `203.0.113.10` with your droplet's IP):

```sh
ssh root@203.0.113.10
```

Install the packages used below (`git`, `ca-certificates`, `curl`, and `nano`), allow SSH, HTTP and HTTPS through the firewall, then install Docker and the Compose plugin:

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

Build the image and start both containers in the background:

```sh
docker compose up -d --build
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
  freshbos -c 'tar czf "/backup/freshbos-data-$(date +%Y%m%d-%H%M%S).tar.gz" -C /data .'
docker compose start freshbos
```

Copy the archive off the server (for example with `scp` or `rclone`) so a lost droplet does not take your backups with it. DigitalOcean's automatic droplet backups are also an easy safety net.

### Database-only SQL export (`backup` script)

`database.sql` contains **database rows only** — it does **not** include uploaded files stored on disk in `/data/files/`. The `download-files.sh` script that `pnpm run backup` also generates uses `cf r2 objects get` and is for Cloudflare R2 installs only; it cannot download files from a Docker volume. Use the volume archive above to back up uploaded files alongside the database.

To export `database.sql`, set `ADMIN_SEED_TOKEN` in `.env` (at least 16 characters, e.g. `openssl rand -hex 32`) and restart Freshbos (`docker compose up -d`). Then run:

```sh
ADMIN_SEED_TOKEN=<your token> pnpm run backup --url https://books.example.com --dest ./backups
```

This writes `backups/freshbos-<timestamp>/database.sql` and `manifest.json`. Keep `database.sql` private: it holds password hashes, bank credentials and Settings secrets. You can also download `database.sql` directly from **Settings → Backups**.

### Restoring a backup

To restore a full volume archive (database and uploaded files) safely — extracting into an empty staging directory first so a bad or missing archive cannot wipe `/data`:

```sh
cd /opt/freshbos
docker compose stop freshbos
docker compose run --rm --no-deps --user 0 --entrypoint sh \
  -v "$(pwd)/backups:/backup:ro" \
  -e ARCHIVE=<archive>.tar.gz \
  freshbos -c '
    set -eu
    STAGE=/data/.restore-staging
    OLD=/data/.restore-old
    rm -rf "$STAGE" "$OLD"
    mkdir -p "$STAGE" "$OLD"
    tar xzf "/backup/$ARCHIVE" -C "$STAGE"
    for item in /data/* /data/.[!.]* /data/..?*; do
      [ -e "$item" ] || continue
      case "$item" in "$STAGE"|"$OLD") continue ;; esac
      mv "$item" "$OLD/"
    done
    for item in "$STAGE"/* "$STAGE"/.[!.]* "$STAGE"/..?*; do
      [ -e "$item" ] || continue
      mv "$item" /data/
    done
    rm -rf "$STAGE" "$OLD"
    chown -R node:node /data
  '
docker compose start freshbos
```

To restore a database-only `database.sql` export into a running Freshbos install (this replaces database rows, leaves existing `/data/files/` untouched, and signs everyone out):

```sh
ADMIN_SEED_TOKEN=<your token> pnpm run restore \
  --url https://books.example.com \
  --file backups/freshbos-<timestamp>/database.sql \
  --yes
```

If you are restoring onto a new server, put the original `SETTINGS_ENCRYPTION_KEY` in `.env` so Freshbos can decrypt saved Settings secrets.

## Updating

Back up first, then pull the latest changes and rebuild:

```sh
cd /opt/freshbos
git pull
docker compose up -d --build
```

Database migrations run automatically on startup. Before running pending migrations on an existing database, Freshbos saves a consistent SQLite snapshot next to `/data/freshbos.sqlite` using SQLite's backup API. If a migration fails, Freshbos enters recovery mode while keeping `/api/health` responding so Caddy stays up and you can open `https://<your-domain>/recovery` with your `SETUP_TOKEN` (or the one-time code from `docker compose logs freshbos`) to inspect the error and restore the pre-migration snapshot, then roll back the container to the previous commit.

## Running directly with Node.js (without Docker)

Needs Node.js 22.23+ and pnpm 11.28.4+.

```sh
pnpm install
pnpm run build:node
FRESHBOS_DATA_DIR=./data PORT=3000 pnpm run start:node
```

Open `http://localhost:3000`. Put a reverse proxy (Caddy, nginx, or similar) in front of it for HTTPS in production, and set `APP_URL`, `SETTINGS_ENCRYPTION_KEY`, and `TRUSTED_PROXIES` in the environment. By default, standalone Node sets `TRUSTED_PROXIES=none` and ignores client-supplied `X-Forwarded-*` headers; set `TRUSTED_PROXIES=loopback` (or your proxy's IP/CIDR, or `private` on an isolated container network) so Freshbos trusts forwarded headers only from your proxy and uses the rightmost untrusted client IP.
