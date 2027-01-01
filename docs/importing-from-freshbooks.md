# Importing from FreshBooks

BosBooks can copy your data from a FreshBooks account into your own install.
The import only reads from FreshBooks: nothing there is changed or deleted.

There are two ways to do it:

- **In the app** (recommended): Settings → Import from FreshBooks. It runs on
  your deployed Worker, in the background, and shows its progress.
- **From the command line** (advanced/offline): export a snapshot to disk on
  your computer, import it into a local SQLite file, then load that into the
  Worker. See [the command-line import](#command-line-import-advancedoffline)
  below.

Both use the same importers, so they produce the same records.

To see which FreshBooks features BosBooks has, and which are still missing, see
[FreshBooks feature parity](freshbooks-parity.md).

## What gets imported

- Clients and their contacts
- Invoices with their lines and payment options
- Estimates
- Payments and credit notes (Overpayment credits stay linked to the invoice they came from)
- Expenses, expense categories, and **receipts** (downloaded into your R2 bucket)
- Recurring expenses (FreshBooks expense profiles), Paused until you turn them on
  ([docs/recurring-expenses.md](recurring-expenses.md))
- Items, services and service rates, and taxes
- Projects, tasks and time entries
- Bills, bill payments and vendors
- Other income
- Manual journal entries. Each line goes to the BosBooks account with the same
  account number, else the same name, and a sub-account to the sub-account of
  that name. A FreshBooks account BosBooks doesn't have is added to your chart
  of accounts. FreshBooks' chart of accounts is also kept for reference.
- Team members, without access: they get no password and no invite email, and
  keep their FreshBooks role (admin, manager, employee, accountant or
  contractor; a FreshBooks owner comes in as an admin). They can't sign in or
  reset a password until you send them an invite from Team Members. People who
  are no longer active in FreshBooks come in archived. You (the owner running
  the import) and anyone already on your team aren't added again. An admin
  running the import adds no one with more than they have themselves (role,
  modules, permissions and clients, as with their invites), and none at all
  without Invite Team Members. A role or status you change here stays when you
  import again. People imported before BosBooks marked them this way are
  marked when you update (an invite already emailed to them still works), and
  an imported Owner who never signed in becomes an Admin. This needs the
  `user:teams:read` scope, like every Read scope (see below).
- FreshBooks reports (invoice details, manual journal entries, payments collected, profit and loss,
  tax summary, trial balance), kept for reference
- Your business details and logo, used only to fill settings that are still
  empty in BosBooks

**Bank deposits** don't come across. BosBooks builds the account's bank transactions
from FreshBooks expenses. To add deposits, open Bank Connections and choose
**Import statement** on the imported account. Adding a new account or connecting
a bank feed for the same dates can book those expenses twice.

Check the preview before importing. BosBooks skips exact matches and flags up to
one statement row per imported expense as a possible duplicate if the amount and
currency match and the dates are within 7 days, even when the names differ.
These rows are left out by default. The switch includes **all** possible
duplicates. If only one is a separate charge, import just that row in a
separate file with the switch on.

Not imported: **retainers**. FreshBooks' API has no endpoint that lists them.
Clients only say that they have one (`has_retainer`, `retainer_id`), so after an
import BosBooks lists **These clients have a retainer in FreshBooks**, in the
import summary and on the Retainers page. Set Up Retainer next to a client opens
the form on that client's page (Clients → client → Retainer → Set Up Retainer).

- A client leaves the list once it has a retainer in BosBooks.
- Owners and admins can take one client off with **No longer needed**, or the
  whole list with **Dismiss all**. It stays off when you import again. A client
  that gets a retainer in FreshBooks later is added by the next import.
- Only team members who can create invoices see the list, and only the clients
  their Client Access lets them see.

Not imported: **default notes and terms** (FreshBooks' Settings → Invoices). The
FreshBooks API doesn't return them, so copy them into Settings → Invoices →
Default Notes and Terms. Each imported invoice and estimate keeps its own notes
and terms.

Every record keeps its raw FreshBooks JSON in the `source_records` table.
Passwords, payment gateway credentials and email settings are never imported.

**Saved cards** can't come through the FreshBooks API. If you used FreshBooks
Payments, Stripe can copy your clients' saved cards into your own Stripe account,
and BosBooks links them to your clients. Your clients don't have to enter them
again. See [Moving saved cards from FreshBooks Payments](moving-saved-cards-from-freshbooks.md).

## Before you start

- You must be the **owner or an admin** of your BosBooks install.
- Set the `SETTINGS_ENCRYPTION_KEY` secret on your Worker (32+ characters):

  ```sh
  openssl rand -base64 32 | pnpm exec cf workers secrets update SETTINGS_ENCRYPTION_KEY --type secret_text
  ```

  BosBooks stores your FreshBooks client secret and OAuth tokens encrypted with
  this key. A production install refuses to store them without it. (A local
  install with `ENVIRONMENT=development` stores them unencrypted and says so.)

- If you set `APP_URL`, it decides the redirect URI below. Otherwise the
  address you opened BosBooks at is used.

## 1. Create a FreshBooks app

FreshBooks only lets registered apps read your data, so you create an app in
your own FreshBooks account. BosBooks never sees your FreshBooks password.

1. Open Settings → Import from FreshBooks in BosBooks. Step 1 shows the
   **redirect URI** to register, for example
   `https://books.example.com/api/import/freshbooks/callback`. Copy it.
2. Sign in to FreshBooks and open the developer page:
   <https://my.freshbooks.com/#/developer>. Create an app. Any name works, for
   example "BosBooks import".
3. Add the redirect URI from step 1, exactly as shown.
4. Under the app's scopes, tick **every Read scope** and leave the Write scopes
   off. BosBooks asks for all the Read scopes when you connect, and FreshBooks
   turns down the whole request if any of them is missing from the app: you
   see "The requested scope is invalid, unknown, or malformed" after signing
   in. Tick the missing ones and connect again.
5. Copy the app's **Client ID** and **Client Secret**.

FreshBooks' own documentation on apps and OAuth:
<https://www.freshbooks.com/api/authentication>.

### FreshBooks needs an https redirect URI

FreshBooks only accepts redirect URIs that start with `https://`. A deployed
Worker (`https://freshbos.<your-subdomain>.workers.dev` or your own domain) is
fine.

For a local install (`pnpm run dev`, which is http), open BosBooks through an
https tunnel, for example with
[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/):

```sh
cloudflared tunnel --url http://localhost:5173
```

Open the `https://….trycloudflare.com` address it prints, sign in there, and
register that address's redirect URI in your FreshBooks app (or set `APP_URL`
to it in `.dev.vars`). The address changes each time the quick tunnel starts.

Anyone with the tunnel's address reaches your dev server. It won't serve the
checkout's `data/` and `backups/` folders (where `pnpm run freshbooks:import`
keeps its database and FreshBooks token, and `pnpm run backup` its copies), or
any `.sqlite`, `*token*.json` or `.env` file. Stop the tunnel when you're done.

## 2. Connect

In step 2, paste the Client ID and Client Secret and click **Connect
FreshBooks**. FreshBooks asks you to sign in and approve read-only access, then
sends you back to BosBooks.

Behind the scenes:

- BosBooks creates a random `state` for this attempt. It is stored hashed,
  belongs to your browser session, expires after 10 minutes and can be used
  only once, so a forged or replayed callback is rejected.
- On the way back, BosBooks exchanges the code for tokens, stores them
  encrypted, and reads `/auth/api/v1/users/me` to find your FreshBooks account
  ID, business ID and business UUID.
- The client secret and tokens are never sent back to the browser.

## 3. Choose the business

If your FreshBooks login belongs to several businesses, pick the one to
import. BosBooks shows each business's name, account ID, business ID and UUID.
With only one business, it is selected for you.

## 4. Import

Click **Start import**. The import runs in the background on your Worker, so
you can leave the page and come back. The page shows the current step, each
resource's pages and counts, downloaded receipts, and any messages.

How it works: a long import needs thousands of FreshBooks API calls, more than
one request may make. The import is a job in the database Durable Object. Each
[Durable Object alarm](https://developers.cloudflare.com/durable-objects/api/alarms/)
imports one page of one resource (or a few receipts), saves its position, and
schedules the next alarm. So:

- When FreshBooks rate-limits the import (HTTP 429), it waits for the time
  FreshBooks asks for (`Retry-After`) and continues. Server errors and network
  problems are retried with increasing waits.
- The access token is refreshed automatically before it expires.
- A restart or redeploy doesn't lose the import: it continues where it was.
- After eight failed attempts in a row it stops. **Retry from where it
  stopped** resumes it from the same page.
- Cloudflare's free plan allows 100,000 database row writes a day, and an import
  of several years of data can reach that. The import then stops, says so and
  keeps its place. Click **Retry from where it stopped** after 00:00 UTC, when
  the limit resets, or move to the Workers Paid plan to finish sooner. It's best
  to leave FreshBooks as it is until then. If something was added there, run a new
  import afterwards: it adds what is missing. If a payment was changed or deleted
  there, its invoice can keep the old balance. A new import with **Overwrite**
  ticked corrects that, but it also replaces what you changed here in imported
  records.
- **Cancel import** stops it. Records imported so far stay.
- A resource FreshBooks refuses (for example an endpoint that doesn't exist
  for your account) is skipped and listed in the messages; the rest of the
  import continues.

## Re-running the import

You can run the import again at any time, for example to pick up records
created in FreshBooks since the last run. A re-run never creates duplicates:
every record is matched on its FreshBooks ID.

- By default, records that were already imported are **left as they are**, so
  edits you made to them in BosBooks are kept. Only new records are added. A new
  payment counts toward the invoice or bill it pays.
- Tick **Overwrite records imported earlier with FreshBooks' current copy** to
  replace previously imported records with what is in FreshBooks now. A recurring
  template that has already made an invoice in BosBooks is left as it is, also
  while it's paused, and the import summary says how many were.

In both modes, records you created in BosBooks are never changed or deleted.

A re-run also picks up what was **deleted in FreshBooks** since an earlier
import. FreshBooks' lists leave deleted records out, so for invoices, payments,
expenses, credits, other income, bills and bill payments the import also asks
for the deleted ones (`search[vis_state]=1`). Each one that an earlier import
brought in is marked deleted in BosBooks too, so it leaves the books and the
lists, and the import summary lists it under **Deleted in FreshBooks**. Balances
that depended on it (an invoice whose payment was deleted, the client's totals)
are worked out again. A deleted record is kept, and listed in the summary, when:

- it is dated on or before the lock date, so the closed period stays as it is;
- something you made in BosBooks uses it: a payment you recorded on the invoice,
  a credit you applied, a bill payment you recorded, or a bank transaction you
  matched to it. Delete it in BosBooks yourself if it should go.

This happens in both modes. The check is skipped for a kind of record when the
run already rewrote every record imported earlier, so a first import makes no
extra calls.

Clients deleted in FreshBooks stay out unless a live imported record (an
invoice, estimate, payment, credit, project, time entry, expense, recurring
invoice or recurring expense) still points to them. When one does, the import
looks up those deleted clients (`search[vis_state]=1`) and brings them in as
**archived**: they stay out of the active client list and nothing about them is
emailed, while their client page, statement and links still open, and the import
summary says how many came in this way. Re-running the import repairs books
imported earlier in both modes; a client you restore to active in BosBooks stays
restored. If an account refuses `search[vis_state]`, the import still finishes.
If a FreshBooks record happens to have the same ID as a record you created in
BosBooks, that FreshBooks record is not imported and the import lists it in
its messages. So are the records that belong to it: when a FreshBooks client is
skipped this way, its invoices, estimates, payments, credits, projects, time
and expenses are skipped too, so none of them (or their contacts) land on your
client with that ID.

In the default mode, the contacts of a client imported earlier stay as you left
them: a contact you removed or changed doesn't come back with a new invoice. A
contact you kept out of the client portal stays out in both modes.

Receipts that were already downloaded are not downloaded again.

The import respects the lock date (Settings → Accounting → Lock Date): it never
adds or changes what a transaction dated on or before it posts. A FreshBooks
record that would (a new payment back-dated into a closed period, an invoice
whose amount changed) is not imported and is listed in the summary. That
includes corrections made in BosBooks: with "Overwrite records imported earlier"
ticked, a locked record you changed here keeps your version rather than going
back to FreshBooks' copy, and a record deleted in FreshBooks stays when deleting
it would change the closed period. A locked record whose posting is unchanged can
still be refreshed (its status, notes or balance after a later payment).

The starter expense categories a new BosBooks business gets are merged into
FreshBooks' categories of the same name, so they don't appear twice.

### Switching gradually: invoice numbers

If you keep using FreshBooks for a while after you start invoicing in
BosBooks, the two can hand out the same invoice number. A recurring template
that is still running in FreshBooks is the usual cause. To avoid it:

- **Stop or pause your recurring templates in FreshBooks** before you switch,
  and set them up in BosBooks instead (importing brings them over).
- **Or leave room:** type a higher number on your first BosBooks invoice, for
  example 100 past the last FreshBooks number (0000112 after 0000012). Later
  BosBooks invoices continue from it (0000113, 0000114), and FreshBooks can keep
  filling in the numbers below it. The same works for estimates and credits.

If it happens anyway, the next import still brings the FreshBooks invoice in
and keeps both. FreshBooks records are matched on their FreshBooks ID, never on
their number, so a FreshBooks payment goes on the FreshBooks invoice it paid,
not on your BosBooks invoice with the same number. The import summary lists it
under **Same number as a record created in BosBooks**, for example "FreshBooks
invoice 0000123 has the same number as an invoice created in BosBooks", with a
link to your invoice. Change the number on one of them: open the invoice, click
**Edit** and type a number no other invoice uses. Renumber the BosBooks one if
you will import again with **Overwrite records imported earlier**, because that
puts FreshBooks' number back on the FreshBooks invoice.

## Disconnecting

Click **Disconnect** in step 2. BosBooks deletes the stored client secret and
tokens and cancels a running import. Everything that was imported stays.

You can also remove the app in FreshBooks' developer page, which revokes its
access.

## Trying the import without a FreshBooks account (development)

`scripts/mock-freshbooks.mjs` is a fake FreshBooks API with a fictional
business, shaped like the real API: an OAuth consent page, the token endpoint,
and paged clients, invoices (two taxes, compound tax, discounts, deposits,
partial payments, credits), estimates, recurring templates, Stripe and PayPal
payments, expenses with receipts, bills, bill payments, vendors, other income,
projects, services and time, manual journal entries, the chart of accounts and
team members, in two currencies (with one rate limit). It is the same data the importer's end-to-end
test imports (`src/server/freshbooks/fake-freshbooks.ts`). `--per-page=N`
changes the page size, `--deleted` also lists deleted records. Point the in-app import at it with `FRESHBOOKS_API_BASE_URL`, which
is honoured only when `ENVIRONMENT=development` (production always talks to
FreshBooks):

```sh
node scripts/mock-freshbooks.mjs 5390
# .dev.vars: ENVIRONMENT=development and FRESHBOOKS_API_BASE_URL=http://localhost:5390
pnpm run dev
```

In Settings → Import from FreshBooks, use Client ID `mock-client-id` and
Client Secret `mock-client-secret`, click **Connect FreshBooks**, then
**Authorize** on the mock's page, then start the import.

## Command-line import (advanced/offline)

The command-line tools export a FreshBooks snapshot to disk and import it into
a local SQLite file, which you then load into a fresh Worker. Use them when
you want a local copy of the raw FreshBooks data, or to prepare a database
offline. They need a development checkout (`pnpm install`) and read `.env` (copy
`.env.example`). The local Worker doesn't read `.env`: `pnpm run dev` only
passes the keys set in `.dev.vars` to it.

1. Create a FreshBooks app as above, with any https redirect URI you control
   (nothing needs to listen there: you copy the code from the address bar).
2. Put `FRESHBOOKS_CLIENT_ID`, `FRESHBOOKS_CLIENT_SECRET` and
   `FRESHBOOKS_REDIRECT_URI` in `.env`.
3. Authorize, and save the token under `data/`:

   ```sh
   pnpm run freshbooks:auth-url            # open the printed URL and approve
   pnpm run freshbooks:token --code=CODE   # exchange the code from the redirect
   ```

4. Export a read-only snapshot, download attached files, import, and validate.
   The account and business IDs are discovered automatically. When the login
   has several businesses, the export lists them and asks you to set
   `FRESHBOOKS_BUSINESS_ID`.

   ```sh
   pnpm run freshbooks:export      # add --only=users,clients,invoices for a subset
   pnpm run freshbooks:files
   pnpm run freshbooks:import      # add --mode=refresh to overwrite earlier imports
   pnpm run freshbooks:validate
   ```

   When using `--only`, include `users` so the download and import can identify
   your business. The export refreshes an expired token and retries rate-limited
   requests by itself.

   `freshbooks:import` keeps to the lock date the same way the in-app import
   does: a record that would change the books on or before it is left out and
   listed in the output, including with `--mode=refresh`.

   To see whether the numbers came over right,
   [check your reports against FreshBooks](#check-your-reports-against-freshbooks).

5. Load the result into your Worker. Set the same `ADMIN_SEED_TOKEN` on the
   Worker (`pnpm exec cf workers secrets update ADMIN_SEED_TOKEN --type secret_text`)
   and in `.env`, deploy,
   then:

   ```sh
   pnpm run cf:export-seed --seed-url https://freshbos.<your-subdomain>.workers.dev
   ```

   Seed a fresh deployment, before running the setup wizard. Imported users
   have no BosBooks password, so the wizard then asks for a one-time setup
   code that the Worker prints to its log (`pnpm exec cf observability tail
   --worker freshbos`, then reload the page). Enter the owner's email from the
   import to claim that account. Afterwards remove the seed token so the
   seeding endpoints disappear: `pnpm exec cf workers secrets delete
   ADMIN_SEED_TOKEN`.

Snapshots under `data/` contain your private financial data: never commit
them.

## Check your reports against FreshBooks

`pnpm run freshbooks:compare` puts BosBooks' reports next to the ones
FreshBooks gives you and lists every amount that differs: Sales Tax Summary,
Profit and Loss, Trial Balance, Payments Collected and Invoice Details.

It uses a fresh copy of your FreshBooks data on your own computer, so you can
run it before you move or after, whichever way you import. Nothing changes in
FreshBooks or in your BosBooks online.

1. Do steps 1 to 3 of the
   [command-line import](#command-line-import-advancedoffline).
2. Export, import into the local copy, and compare:

   ```sh
   pnpm run freshbooks:export      # every year; or one period: --start=2026-01-01 --end=2026-12-31
   pnpm run freshbooks:import
   pnpm run freshbooks:compare     # add --report=tax-summary for one report
   ```

`0 difference(s)` after a report means it matches. A difference shows both
amounts and the records to look at first:

```
- [profit-loss] (2025-01-01..2025-12-31, CAD, accrual) Net Profit: FreshBooks 900.00 CAD vs BosBooks 870.00 CAD (diff -30.00 CAD). Records that no longer match FreshBooks' copy: invoice 2001, payment 3001.
```

If you think BosBooks is wrong, run the comparison again with `--share` and
[open an issue](https://github.com/wesbos/freshbos/issues) with the output. It
leaves out names, invoice numbers and the amounts themselves, and shows only
the size of each difference. Read it before you post it.
