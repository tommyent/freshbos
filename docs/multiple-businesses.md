# Multiple businesses

One BosBooks install can hold several businesses, each with its own books, under
one login per person (FreshBooks: the business menu). The business you set up
on first run is business #1. Every other business has an id like
`biz_0123456789`.

## Creating a business

- Open the business menu at the top of the sidebar and choose **Create a
  business**. Give it a name, country, base currency and time zone. Its date
  and number format follows the country (change it in Settings).
- Only an **Owner** of at least one business on the install can create one.
  Admins, managers, employees, contractors and accountants can't.
- You become the new business's Owner, with the login you already have.
- If you manage Settings in the business you create it from (Admin or
  Owner), the new business starts with the same email setup (provider,
  server or key, From address). Templates, the signature and the reply-to
  address aren't copied.
- Personal access tokens and connected apps can't create businesses. Only a
  signed-in person can.

## Switching, and each tab

- The business menu lists your businesses with your role in each, plus any
  invitations waiting for you. Pick one to switch.
- **Each tab keeps its own business.** Switching in one tab never changes
  what another tab shows or saves to. A new tab opens the business you
  switched to last.
- Links you copy from a business (`?business=<id>`) open that business.
- If a tab names a business you've left, or one you're no longer in, it opens
  one of your other businesses instead.
- Client links (invoices, estimates, the client portal, checkout) always open
  the business they came from, whatever business you have open.

## Inviting someone who already has a login

- Add them in **Team Members** with the email they sign in with. They don't
  get a second login: the invitation waits in their business menu (and on
  **My Account**) to **Accept** or **Decline**.
- The invite answers the same whether or not the address already has a login,
  and the team list shows the name typed in the invite until they accept.
- **Accepting needs a sign-in email confirmed by this business or the
  install.** If theirs isn't, Accept emails them a link (through the install's
  email, else the inviting business's). They open it, then accept again. An
  address confirmed only through another business's own email doesn't count:
  that business could have read the link. Setting a password from an emailed
  invite or password reset link also confirms the address, for whoever's email
  carried it.
- **Without email set up** in the inviting business or the install, that link
  can't be sent, so they can't join yet. Their Accept says the install can't
  send email yet and to ask the owner to set it up. See
  [configuration.md](configuration.md#email).
- Once they accept, their name and sign-in email are their own (My Account),
  in every business, and a business can't change them.
- A password reset link never makes someone a member of a business they're
  only invited to: they accept the invitation themselves, signed in.
- A business can't change their password, and sends them a reset link only
  through mail it can't read (the install's), once they belong to another
  business too. Otherwise they reset it themselves with **Forgot password?**
  on the sign-in page.
- **Changing your sign-in email** (My Account, with your current password)
  emails a link to the new address. The change happens only when that link is
  opened, in every business at once; until then you keep signing in with the
  old address, which is told about the request and the change.

## Email for sign-in links

A login is shared by all of its person's businesses, so a link that resets a
password or changes or confirms a sign-in email goes only through mail no
other member could read for them. A business's own email (its SMTP server or
Resend/Postmark key, which only its Owners can change) sends them for people
who belong to that business alone. For everyone else BosBooks uses the
install's email (the Worker's `EMAIL_PROVIDER` / `SMTP_*` / `EMAIL_API_KEY`
variables, or Cloudflare Email Service), else the email of a business the
person owns, else sends nothing ("Forgot password?" still answers the same).
**Set up install-level email on a multi-business install.** See
[configuration.md](configuration.md#several-businesses-set-up-install-level-email).

After a password reset or change, the review of personal access tokens and
connected apps covers every business you belong to, and **Revoke all**
revokes them in every business.

- **Leave** (on My Account) takes you out of a business. To join it again you
  need a new invitation.

## Roles per business

- Your role (Owner, Admin, Manager, Employee, Contractor, Accountant), module
  permissions, client access, job title and rates are set separately in each
  business. You can be an Owner in one and a contractor in another.
- Suspending or removing someone in one business doesn't affect the others,
  or sign them out of them.

## Deleting and restoring a business

- An **Owner** deletes the business they're in under **Settings → Basic
  Information → Delete this business**, by typing its name and their password.
  Tokens and connected apps can't.
- **Deleting hides the business and stops everything it does. Its records stay
  on the install,** and there is no way to erase them from BosBooks. Old
  entries in its activity log still expire, as they always do.
- While it's deleted, nobody can open it: it's in nobody's business menu, and
  its API, tokens, connected apps, client portal and client links answer that
  there's nothing there, without naming it. It sends no email or webhooks,
  issues no recurring invoices, charges no cards, reads no bank or emailed
  receipts, runs no plugins and makes no backups.
- A payment a client made on Stripe or PayPal just before is still recorded
  when Stripe or PayPal reports it. You see it in Payments and on its invoice
  after a restore.
- **Any of its Owners can restore it at any time**, from **My Account →
  Deleted businesses**. It comes back as it was: its records and reports,
  members and roles, invitations, tokens and connected apps.
- What came due while it was deleted never happens, not later either: no
  invoice, no charge, no email to a client. Recurring invoices, retainers,
  reminders and automatic charges continue with the next one that comes due
  after you restore it. A retainer continues with its next full period.
- The **first business** on an install can't be deleted: sign-in and setup run
  in it. Nor can your only active business: create another one first.
- Someone whose only business was deleted can't sign in until an Owner who also
  has another business restores it. Keep that other business for as long as you
  may want the deleted one back.

## What's shared and what's separate

| Shared by every business (one per person)                                  | Separate in each business                                               |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Login: sign-in email, password, two-factor, sessions                       | Books: clients, invoices, estimates, expenses, time, projects, reports  |
| Profile on **My Account**: name, email, phone, time zone, language         | Settings: business profile, taxes, templates, payments, email, webhooks |
| The Worker, its secrets and environment variables (except Stripe's, below) | Team members, roles and permissions                                     |
| The R2 bucket (each business's files are under `b/<business id>/`)         | Personal access tokens and connected apps (MCP)                         |
|                                                                            | Activity log, restore points and backups                                |

There are no combined reports across businesses.

## MCP and webhook URLs

Each business has its own URLs. Business #1 keeps the plain ones, so anything
set up before you added a business keeps working.

| What                                                 | Business #1            | Another business                     |
| ---------------------------------------------------- | ---------------------- | ------------------------------------ |
| [MCP](mcp.md) (AI assistants)                        | `/api/mcp`             | `/api/mcp/<business id>`             |
| Stripe webhook                                       | `/api/webhooks/stripe` | `/api/webhooks/stripe/<business id>` |
| PayPal webhook                                       | `/api/webhooks/paypal` | `/api/webhooks/paypal/<business id>` |
| Plaid webhook                                        | `/api/webhooks/plaid`  | `/api/webhooks/plaid/<business id>`  |
| [Emailed receipts](receipts.md#emailing-receipts-in) | `receipts@your-domain` | `receipts+<business id>@your-domain` |

- Settings → Payments shows each business's Stripe and PayPal webhook URL, and
  **AI Assistants** shows its MCP address. Add one MCP connector per business:
  a connector's sign-in works only for the business it was added for.
- [Outgoing webhooks](webhooks.md) are set up per business.

## Stripe keys

- `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_PUBLISHABLE_KEY` set
  on the Worker apply to **business #1 only**.
- Another business connects its own Stripe account in **Settings →
  Payments**, with its own webhook URL (above). In production, add a webhook
  endpoint in Stripe for **each** business's URL.
- Two businesses can share one Stripe or PayPal account. Every Stripe object
  and PayPal order BosBooks makes names its business, and each business records
  only its own payments, even though Stripe sends every event to every endpoint
  on the account.
- In development, run one `stripe listen` per business, each forwarding to that
  business's URL and printing its own signing secret (enter it in that
  business's Settings → Payments):

  ```sh
  stripe listen --forward-to localhost:5173/api/webhooks/stripe              # business #1
  stripe listen --forward-to localhost:5173/api/webhooks/stripe/biz_...      # another business
  ```

  If a webhook doesn't arrive, the payment is still recorded when the client
  comes back to the invoice from Checkout, or in the background within the hour.

- Other environment settings (email, Plaid, AI) apply to every business.

## Backups and restores

- **Settings → Backups** works on the business you're in: undoing an update,
  restore to a moment, backup download and restore from a file. Other
  businesses aren't touched.
- Logins live in a separate directory, so restoring a business's books doesn't
  change anyone's password or two-factor. Restoring a backup file signs out
  the people who sign in to that business only, and gives them the backup's
  passwords, two-factor and access tokens. Anyone who also belongs to another business keeps their sign-in as it is (password, two-factor, sessions and access tokens). Going back to before that restore gives everyone back the sign-in they had.
- A backup leaves out the password and two-factor of anyone who also belongs
  to another business on the install: they keep their own. Restored to a
  **new** install, those people have no password there yet. The restore says
  how many (`membersWithoutPassword`); each uses **Forgot password?** (with
  email set up), or whoever runs the install sets one with
  `pnpm run auth:set-password`.
- From the command line, `pnpm run backup` and `pnpm run restore` take
  `--business biz_...` (or `BOSBOOKS_BUSINESS`). Without it they use business
  #1. See [deploy-cloudflare.md](deploy-cloudflare.md#backups).
- Files in R2 aren't in the database backup. Each business's files are under
  `b/<business id>/` in the bucket (business #1's are at the top level).

## Limits

- A business can be deleted and restored, but not archived.
- Only an Owner can create a business, from a business they own. Team Members
  → Access → **Create New Business Entities** can give it to someone else.
  **Switch & Manage Multiple Businesses** (on for every role) can be turned off
  for a member: that business's menu then lists only itself.
- Env Stripe keys are business #1's only (above).
- Inviting someone who already has a login needs email set up in that business
  or the install, unless their sign-in email was already confirmed through
  it.
- Without install-level email, someone who belongs to several businesses and
  owns none of them gets no password reset email: whoever runs the install
  sets their password with `pnpm run auth:set-password`.
