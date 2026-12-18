# Deploying Freshbos with Docker on a VPS

Run Freshbos on any Linux server (DigitalOcean, Hetzner, Linode, Vultr, or your own machine) with Docker Compose and no Cloudflare account.

## How it is laid out

- **App (`freshbos`):** runs Freshbos on Node.js (`scripts/node-server.mjs`), serving both the web app and `/api/*`.
- **Database and uploaded files:** stored in a single Docker volume (`freshbos_data`, mounted at `/data`). SQLite lives at `/data/freshbos.sqlite` and uploaded receipts, logos and attachments live under `/data/files/`. Schema migrations run automatically when the container starts.
- **HTTPS reverse proxy (`caddy`):** listens on ports 80 and 443, automatically obtains and renews a Let's Encrypt TLS certificate for your domain, and forwards traffic to `freshbos:3000`.
- **Background jobs:** recurring invoices, recurring expenses, reminders, late fees, notification emails, webhooks and FreshBooks imports run automatically inside the app container.

Cloudflare-only features (Cloudflare Email Service, Cloudflare Email Routing for emailed-in receipts, Cloudflare Workers AI, and Cloudflare's 30-day PITR restore points) are not used on Docker. Use SMTP, Resend or Postmark for email; OpenAI, Gemini or OpenRouter for AI categorization; and the backup steps below for backups.

## 1. Create a server and point your domain

These steps use a **DigitalOcean Droplet** as an example; any Ubuntu 24.04 server works the same way.

1. In DigitalOcean, click **Create → Droplets**.
2. Choose **Ubuntu 24.04 LTS**.
3. Pick a plan with at least **2 GB of RAM** (recommended so the image builds smoothly; on a 1 GB droplet, add a 2 GB swap file first).
4. Add your SSH key (or set a root password) and click **Create Droplet**.
5. Copy the droplet's public IPv4 address.
6. At your DNS provider, create an **A** record pointing your domain (for example, `books.example.com`) to that IPv4 address. Wait a minute for DNS to update.

## 2. Connect and install Docker

Open a terminal on your computer and connect to the droplet (replace `203.0.113.10` with your droplet's IP):

```sh
ssh root@203.0.113.10
```

Allow SSH, HTTP and HTTPS through the firewall, then install Docker and the Compose plugin:

```sh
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

Open `.env` in an editor:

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

### Database backup with the `backup` script

Set `ADMIN_SEED_TOKEN` in `.env` (at least 16 characters, e.g. `openssl rand -hex 32`) and restart Freshbos (`docker compose up -d`). Then run the existing backup script from your computer (or any checkout with pnpm installed):

```sh
ADMIN_SEED_TOKEN=<your token> pnpm run backup --url https://books.example.com --dest ./backups
```

This writes `backups/freshbos-<timestamp>/database.sql` (every table's rows) and `manifest.json`. Keep `database.sql` private: it holds password hashes, bank credentials and Settings secrets.

You can also download `database.sql` directly from the app under **Settings → Backups**.

### Backing up uploaded files and the data volume

Uploaded receipts, logos and attachments live in `/data/files/` inside the `freshbos_data` Docker volume, alongside `/data/freshbos.sqlite`. To archive the entire volume (database and uploaded files) into a timestamped tarball on the server:

```sh
cd /opt/freshbos
mkdir -p backups
docker compose stop freshbos
docker run --rm \
  -v freshbos_freshbos_data:/data:ro \
  -v "$(pwd)/backups:/backup" \
  alpine tar czf "/backup/freshbos-data-$(date +%Y%m%d-%H%M%S).tar.gz" -C /data .
docker compose start freshbos
```

Copy the archive off the server (for example with `scp` or `rclone`) so a lost droplet does not take your backups with it. DigitalOcean's automatic droplet backups are also an easy safety net.

### Restoring a backup

To restore a `database.sql` export into a running Freshbos install (this replaces all data and signs everyone out):

```sh
ADMIN_SEED_TOKEN=<your token> pnpm run restore \
  --url https://books.example.com \
  --file backups/freshbos-<timestamp>/database.sql \
  --yes
```

To restore a full volume archive (database and uploaded files):

```sh
cd /opt/freshbos
docker compose stop freshbos
docker run --rm \
  -v freshbos_freshbos_data:/data \
  -v "$(pwd)/backups:/backup:ro" \
  alpine sh -c 'rm -rf /data/* && tar xzf /backup/<archive>.tar.gz -C /data && chown -R 1000:1000 /data'
docker compose start freshbos
```

If you are restoring onto a new server, put the original `SETTINGS_ENCRYPTION_KEY` in `.env` so Freshbos can decrypt saved Settings secrets.

## Updating

Back up first, then pull the latest changes and rebuild:

```sh
cd /opt/freshbos
git pull
docker compose up -d --build
```

Database migrations run automatically on startup. Your database and uploaded files stay intact in the `freshbos_data` volume.

## Running directly with Node.js (without Docker)

Needs Node.js 22.23+ and pnpm 11.28.4+.

```sh
pnpm install
pnpm run build:node
FRESHBOS_DATA_DIR=./data PORT=3000 pnpm run start:node
```

Open `http://localhost:3000`. Put a reverse proxy (Caddy, nginx, or similar) in front of it for HTTPS in production, and set `APP_URL` and `SETTINGS_ENCRYPTION_KEY` in the environment.
