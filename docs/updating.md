# Updating BosBooks

> **BosBooks was called Freshbos until v0.8.26.** Only the name changed. Existing installs keep their Worker name `freshbos` (and its bucket, cookies and other internal ids), so there is nothing to do when updating. Your copy's weekly update workflow is still called **Update Freshbos**.

BosBooks ships as numbered releases (`v0.1.0`, `v0.2.0`, ...) on [GitHub Releases](https://github.com/wesbos/freshbos/releases). Each release lists what changed.

**How you'll know:** owners and admins see a banner in the app when a newer release is out. The Worker checks GitHub at most every 12 hours, sending only the app name. The running version is shown at the bottom of the sidebar and in `GET /api/health`.

**Security releases are emailed.** Once a day each business also asks GitHub about security releases, and emails its owners and admins once when a security fix is out in a newer version than the one running, and once when a coming security release is announced, with its date and time (see [SECURITY.md](../SECURITY.md#security-releases)). The emails need email set up in **Settings → Email**, and stop when someone turns off all their email notifications. Set the `UPDATE_CHECK` variable to `off` to turn off the banner's check and these emails.

**After v0.1.0, signing in moves to Better Auth** (it adds two-factor authentication and sign-in for MCP apps). Passwords keep working, but everyone is signed out once and signs in again. Personal access tokens and client portal sign-ins are unaffected.

**Database changes are automatic.** Migrations run inside the Durable Object the first time the new version starts. There is nothing to run by hand. Just before they run, BosBooks saves a restore point, so you can [undo the update](#undo-an-update). To keep your own copy too, download a backup from **Settings → Backups** first (or `pnpm run backup`, see [deploy-cloudflare.md](deploy-cloudflare.md#backups)).

**Update from the banner.** The banner reads "BosBooks 0.8.8 is ready." with an **Update** button. When the app knows which GitHub repository it was built from, Update opens two steps, each opening GitHub in a new tab: **Get the update ready** opens **Actions → Update Freshbos**, where you click **Run workflow**, then **Run workflow** again, and give it about a minute; **Install it** opens your copy's open workflow-authored **Update Freshbos** pull request (or you can open one directly from your repository's `freshbos-update` branch if Actions isn't allowed to open pull requests). Before clicking **Merge pull request**, verify the pull request comes from your own repository's `freshbos-update` branch. Run the workflow first even when a pull request is open: on its own it runs only on Mondays, so the open one may carry an older release. The app finds the repository from the build (GitHub Actions, or the `origin` remote in Workers Builds). If Update opens this page instead, set the `BOSBOOKS_REPOSITORY` variable to `your-name/your-repo`. The Worker never holds a GitHub token, so the update itself still happens on GitHub. If you deploy from the command line, merging doesn't deploy: follow [If you deployed with the CLI](#if-you-deployed-with-the-cli). When the daily security check above has found a security fix in the new release, the banner says **Security update** (so it needs email or push notifications set up, as the check does). Close the banner to hide it until the next release. The security emails list the same two steps.

**Steps by hand.** Some releases need something BosBooks can't do for you, such as a new event on your Stripe webhook. The **Update** panel lists the steps of every release between yours and the new one. After the update, owners and admins see the ones still left in a banner, until someone clicks **Done**. Steps for Stripe or PayPal are shown only when you use it.

## If you used the Deploy to Cloudflare button

Your copy of the repository has an **Update Freshbos** GitHub Action. Every Monday it brings in the latest release and opens a pull request from your repository's `freshbos-update` branch. Verify the pull request comes from your own repository's `freshbos-update` branch, then merge it and Workers Builds deploys the update. Run it any time from **Actions → Update Freshbos → Run workflow**.

- If the Action can't open pull requests, it opens an issue with a link instead. To fix that, turn on **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**.
- If the update conflicts with changes you made, or changes GitHub workflow files, it opens an issue asking you to update by hand:

```sh
git clone <your copy> && cd <your copy>
npm run update:freshbos   # brings in the latest release as one commit; fix any conflicts it lists
git push                  # Workers Builds deploys it
```

## If you deployed with the CLI

```sh
git pull                  # or: npm run update:freshbos, for a copy without this repo's history
pnpm install
pnpm run deploy
```

`pnpm run deploy` also restarts the database on the new version straight away (see [Right after an update](#right-after-an-update)).

`npm run update:freshbos` updates to the latest release. To follow every commit on `main` instead, run it with `FRESHBOS_UPSTREAM_BRANCH=main`.

## Right after an update

The books live in a Durable Object. By default, Cloudflare lets a busy one [keep running its old code for up to 5 minutes](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) after a deploy, while the web app is already new. Until it switches, new features can fail and security fixes in the database aren't active yet. The app says the update is finishing.

- **`pnpm run deploy`** passes `--durable-objects-code-update-mode immediate`, so the database switches straight away. Work under way is interrupted, and background jobs continue on the new version.
- **Workers Builds (Deploy button copies)** that deploy with `npx cf deploy --prebuilt` don't. To switch straight away there too, change the deploy command under the Worker → **Settings → Build** to `npx cf deploy --prebuilt --durable-objects-code-update-mode immediate`.

To check, open `/api/health`: `version` is the database's and `worker.version` the web app's. When they match, the update is done. If they still differ after 5 minutes, [open an issue](https://github.com/wesbos/freshbos/issues).

## Undo an update

Before the Durable Object runs a new version's migrations, it saves a restore point: a [point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api) bookmark, with the old and new database versions and the app version. Owners can go back to the last one in **Settings → Backups** with **Undo the last update**.

- It puts the whole database back to that moment and restarts it. What was entered since is lost from the books: you see how much before you confirm, and get a list of it afterwards. Clients aren't billed, reminded or charged again for what already went out ([Backups](deploy-cloudflare.md#backups)). It asks for your password again, and your two-factor code (or a backup code) if it's on.
- **Undo the last restore** goes back to the moment just before.
- **Restore to a moment** (same page) goes back to any date and time in the last 30 days, also to before an older update.
- Cloudflare keeps 30 days of history.
- It covers the database only. Files in R2 aren't touched by migrations, and aren't rolled back.
- Point-in-time recovery isn't available in local development.

**Going back to an older version takes two steps, in this order:**

1. Roll the Worker back to the version before the update: Cloudflare dashboard → **Workers & Pages** → your Worker → **Deployments**, pick the earlier deployment, **Rollback**. Cloudflare's rollback docs warn that older code can fail on data whose structure changed, which is what a migration does, so:
2. **Settings → Backups** → **Undo the last update** (or **Restore to a moment**, right before an older one).

The other way round, the newer version still running would see the older database and update it again.

### Sign-in data and restore points

Sign-in data lives in its own Durable Object, the directory: people, passwords, two-factor, sessions, personal access tokens and connected apps. The update that added the directory copies this data there on its first start, keeping every id, so nobody is signed out. Restore points (and restoring to a moment) cover the books only, so restoring one doesn't change anyone's password or sign out connected apps. Restoring a backup file brings back the passwords, two-factor and access tokens from the file for the people who sign in to that business only, and signs them out. Anyone who also belongs to another business keeps their sign-in as it is (password, two-factor, sessions and access tokens).

Rolling back past that update works: the business database still has its sign-in tables as they were before the update. Anyone who changed their password since then uses their old password again, and anyone who signed in since then signs in again.

## If an update fails

Each migration runs in its own transaction, so a migration that throws undoes itself. But when an update brings several migrations and a later one throws, the earlier ones stay applied, and the database can't start. BosBooks then runs in **recovery mode**: the app shows "couldn't start after an update", and every API request answers `503` with `"recovery": true`.

1. Open `https://<your site>/recovery`. Enter your `SETUP_TOKEN` secret or, if you didn't set one, the one-time code printed in the Worker log (dashboard → your Worker → **Logs**, or `pnpm exec cf observability tail --worker <worker name>`).
2. It shows the error and the restore point saved just before this update (the first one, even if the object restarted in recovery mode since). If this update saved none, it says so: it never offers an earlier update's restore point, which would undo more than this update. Then roll back (step 3) and restore a backup file if you need to. Click **Restore the database to before the update**. The database goes back to that moment and restarts. So that the same version doesn't run the update again, a small marker in the R2 bucket (`_freshbos/migration-hold.json`, or `b/<business id>/_freshbos/migration-hold.json` for a business other than your first) holds it back: that business stays in recovery mode, showing that the database was restored. Each business has its own marker, so restoring one doesn't hold back the others.
3. Roll the Worker back to the version before the update (dashboard → **Deployments**). The older version starts on the restored database. A different version (the rollback, or a later fixed release) ignores the marker.
4. Please [open an issue](https://github.com/wesbos/freshbos/issues) with the error, without any of your data.

When an update's migrations have all run, its restore point is marked completed. If start-up fails later with the database up to date (no migrations pending), it isn't a failed update: `/recovery` shows the error and a **Try again** button, but offers no restore point, since restoring wouldn't fix it. If it started after a deploy, roll the Worker back to the previous version (dashboard → **Deployments**) and [open an issue](https://github.com/wesbos/freshbos/issues) with the error. Earlier restore points are still in **Settings → Backups** once the site starts again.

Without an R2 bucket there's no marker: the restore happens when the database next restarts, so roll the Worker back straight after. **Try the update again instead** (shown after a restore) removes that business's marker and restarts it.

**On the Workers Free plan**, Cloudflare stops the database once the day's [reads or writes](https://developers.cloudflare.com/durable-objects/platform/pricing/) are used up, which a large FreshBooks import can do. BosBooks then says so, with the time the limit resets (00:00 UTC). Nothing needs restoring, and no code is needed: open it again after that time, or sooner if you move to the Workers Paid plan.

## Moving from Wrangler to the cf CLI (one time)

BosBooks now uses the [`cf` CLI](https://developers.cloudflare.com/cf/) and `cloudflare.config.ts` instead of Wrangler and `wrangler.jsonc`. Your data, uploaded files and secrets stay where they are: `cf deploy` updates the same Worker, Durable Object and R2 bucket.

- **Your `wrangler.jsonc` differs from the original** (you renamed the Worker or the R2 bucket, removed the bucket, added `vars`, or the Deploy button wrote the names you picked into it): the update reports a conflict in `wrangler.jsonc`. Make the same changes in `cloudflare.config.ts`, above all the `FILES` bucket `name` and the Worker `name`. Otherwise the next deploy uses a new, empty bucket, and a CLI deploy also goes to a new Worker (Workers Builds always deploys to the Worker it's connected to). Then `git rm wrangler.jsonc` and commit.
- **The update lists no conflicting files** (it prints `patch does not apply`, or the Action's issue has an empty list): this happens in Deploy button copies whose `wrangler.jsonc` differs from the original, and the update brought in nothing. To apply it:
  1. Undo the attempt with `git reset --hard`, or with `git revert <commit>` if you already committed it.
  2. Keep a copy of your `wrangler.jsonc` (`cp wrangler.jsonc ../my-wrangler.jsonc`). Then put the original back and commit it. `<old>` is the first commit in the update's `Applying BosBooks changes <old>..<new>` line: `curl -fsSL https://github.com/wesbos/freshbos/raw/<old>/wrangler.jsonc -o wrangler.jsonc && git commit -am "Restore the original wrangler.jsonc"`.
  3. Run `npm run update:freshbos` again. It applies now.
  4. Copy your names from `../my-wrangler.jsonc` into `cloudflare.config.ts` as described above, then commit and push.
- **Deploy button copies:** this update changes GitHub workflow files, so the Update Freshbos Action asks you to update by hand once (see above). Workers Builds keeps the commands it was set up with. The build and deploy defaults (`npm run build`, `npm run deploy`) now run `cf`; the preview command for other branches (`npx wrangler preview` by default) doesn't, so change it to `npx cf previews deploy` under the Worker → **Settings → Build**. While you're there, set the build command to `npx cf build` and the deploy command to `npx cf deploy --prebuilt --durable-objects-code-update-mode immediate`, so deploys don't build twice and [the database switches straight away](#right-after-an-update).
- **CLI deploys:** `cf` has its own login. Run `pnpm exec cf auth login` once before `pnpm run deploy`.
- **pnpm:** BosBooks now uses pnpm instead of npm. [Install pnpm](https://pnpm.io/installation) (on Node 24, `corepack enable` does it), then run `pnpm install`. Workers Builds picks pnpm up from `pnpm-lock.yaml`.
- **Local development:** local data moves from `.wrangler/state/` to `.cloudflare/state/`. To keep it, run `mkdir -p .cloudflare && mv .wrangler/state .cloudflare/state` before the first `pnpm run dev`.
