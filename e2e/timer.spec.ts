import {
  OWNER_STATE,
  api,
  create,
  createClient,
  expect,
  test as baseTest,
  today,
  uniq,
} from "./helpers";
import { firstName, newLogin } from "./business-helpers";
import type { Login } from "./business-helpers";

// Running timers persist per user on the server (#695): run this spec serially under its own
// isolated owner login so parallel E2E specs sharing OWNER_STATE never contend on one timer.
let timerOwner: Login;
let timerState: Awaited<ReturnType<Login["context"]["storageState"]>>;

const test = baseTest.extend({
  context: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ storageState: timerState });
    await provide(ctx);
    await ctx.close();
  },
  page: async ({ context }, provide) => {
    const page = await context.newPage();
    page.on("dialog", (d) => void d.accept());
    await provide(page);
  },
});

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ browser }) => {
  const bootstrapCtx = await browser.newContext({ storageState: OWNER_STATE });
  const bootstrapPage = await bootstrapCtx.newPage();
  timerOwner = await newLogin(bootstrapPage, browser, {
    role: "owner",
    name: firstName("Timer"),
    businessId: "primary",
  });
  timerState = await timerOwner.context.storageState();
  await timerOwner.context.close();
  await bootstrapCtx.close();
});

test.afterEach(async ({ page }) => {
  await api(page, "DELETE", "/api/timer");
});

// ▶ on a logged entry while the timer still holds time that isn't logged: the timer says so and asks
// whether to log that time first or discard it, then times the entry. The held time is never
// dropped unasked.
test("play on an entry while the timer holds time asks to log or discard it, then times the entry", async ({
  page,
}) => {
  const note = uniq("Homepage copy");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });
  const holdTimeThenPlay = async () => {
    await page.goto("/time-tracking");
    await expect(play).toBeVisible();
    // The timer holds 15:30 from earlier (its saved state: one per business, and the first one's).
    await page.evaluate(() => {
      const held = JSON.stringify({ running: false, elapsedSec: 930, startedAtMs: null });
      const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
      for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
    });
    await page.reload();
    await play.click();
    const ask = timer.getByRole("alert");
    await expect(ask).toHaveText(
      /The timer still has 00:15:30 from earlier that isn't logged\. Log it first, or discard it and start timing this entry\./,
    );
    return ask;
  };

  // Cancel keeps the held time, as it was.
  await (await holdTimeThenPlay()).getByRole("button", { name: "Cancel" }).click();
  await expect(timer.getByRole("alert")).toHaveCount(0);
  await expect(timer).toContainText("00:15:30");
  await expect(timer.getByRole("button", { name: "Resume" })).toBeVisible();

  // Discard it: the entry's own time runs on.
  await (await holdTimeThenPlay()).getByRole("button", { name: "Discard it" }).click();
  await expect(timer.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(timer).toContainText(/01:00:0\d/);
  await expect(timer).toContainText("Resuming the entry on");
  await expect(timer.getByLabel("Note")).toHaveValue(note);

  // Log it first: the held time becomes its own entry, then the entry's time runs on.
  const logged = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/timeEntries"),
  );
  await (await holdTimeThenPlay()).getByRole("button", { name: "Log it first" }).click();
  expect((await (await logged).json()).data.duration).toBe(960);
  await expect(timer.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(timer).toContainText(/01:00:0\d/);
  await expect(timer.getByLabel("Note")).toHaveValue(note);
});

// Pausing a running held timer keeps the prompt open; only Resume dismisses it to keep the held time.
test("Pause keeps the busy-timer prompt open and Resume dismisses it", async ({ page }) => {
  const note = uniq("Pause keep");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });
  await page.goto("/time-tracking");
  await expect(play).toBeVisible();
  await page.evaluate(() => {
    const held = JSON.stringify({
      running: true,
      elapsedSec: 930,
      startedAtMs: Date.now() - 2000,
    });
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
    for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
  });
  await page.reload();
  await play.click();
  const ask = timer.getByRole("alert");
  await expect(ask).toContainText("The timer is still running, and that time isn't logged.");

  await timer.getByRole("button", { name: "Pause" }).click();
  await expect(ask).toContainText(/The timer still has 00:15:3\d from earlier that isn't logged\./);

  await timer.getByRole("button", { name: "Resume" }).click();
  await expect(timer.getByRole("alert")).toHaveCount(0);
  await expect(timer).toContainText(/00:15:3\d/);
});

// If localStorage holds time that this tab's React state doesn't have yet, play must load and keep
// that held time instead of wiping it with stale empty state.
test("play loads held time from storage instead of wiping it with stale state", async ({
  page,
}) => {
  const note = uniq("Stale state");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });
  await page.goto("/time-tracking");
  await expect(play).toBeVisible();
  await page.evaluate(() => {
    const held = JSON.stringify({ running: false, elapsedSec: 930, startedAtMs: null });
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
    for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
  });
  await play.click();
  const ask = timer.getByRole("alert");
  await expect(ask).toContainText("The timer still has 00:15:30 from earlier that isn't logged.");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(timer).toContainText("00:15:30");
});

// Right after starting a timer (< 1s elapsed), handleLogTime ignores tracked <= 0, so Log it first
// waits until there is at least 1 second to log instead of silently doing nothing.
test("Log it first waits until a newly started timer has 1 second recorded", async ({ page }) => {
  const note = uniq("First second");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });
  await page.goto("/time-tracking");
  await expect(play).toBeVisible();
  await page.evaluate(() => {
    const held = JSON.stringify({ running: true, elapsedSec: 0, startedAtMs: Date.now() });
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
    for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
  });
  await play.click();
  const ask = timer.getByRole("alert");
  const logFirst = ask.getByRole("button", { name: "Log it first" });
  await expect(logFirst).toBeDisabled();
  const logged = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/timeEntries"),
  );
  await expect(logFirst).toBeEnabled({ timeout: 3000 });
  await logFirst.click();
  expect((await (await logged).json()).data.duration).toBe(60);
  await expect(timer.getByLabel("Note")).toHaveValue(note);
});

// Keyboard users land on the alert when pressing Enter on play, and return to play when it closes.
test("busy-timer prompt takes focus on open and returns it to play when it closes", async ({
  page,
}) => {
  const note = uniq("Focus path");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });
  await page.goto("/time-tracking");
  await expect(play).toBeVisible();
  await page.evaluate(() => {
    const held = JSON.stringify({ running: false, elapsedSec: 930, startedAtMs: null });
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
    for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
  });
  await page.reload();
  await play.focus();
  await page.keyboard.press("Enter");
  const ask = timer.getByRole("alert");
  await expect(ask).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(ask.getByRole("button", { name: "Log it first" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(ask.getByRole("button", { name: "Discard it" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(play).toBeFocused();

  // Log it first goes away with the prompt once the time is logged: focus goes back to play too.
  await page.keyboard.press("Enter");
  await expect(ask).toBeFocused();
  await page.keyboard.press("Tab");
  const logged = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/timeEntries"),
  );
  await page.keyboard.press("Enter");
  await logged;
  await expect(timer.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(play).toBeFocused();
});

// Covers held time with a client, resuming the same entry directly, and cross-tab logging (#275).
test("held time with a client, same-entry resume, and cross-tab logging work together", async ({
  page,
  context,
}) => {
  const client = await createClient(page);
  const note = uniq("Client timer");
  const entry = await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    duration: 3600,
    billable: true,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const play = page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" });

  await page.goto("/time-tracking");
  await expect(play).toBeVisible();
  // Hold time belonging to a client, then log it from a second /timer tab.
  await page.evaluate(
    ({ clientId }) => {
      const held = JSON.stringify({
        running: false,
        elapsedSec: 930,
        startedAtMs: null,
        clientSourceId: clientId,
        billable: true,
      });
      const keys = Object.keys(localStorage).filter((k) => k.startsWith("freshbos:timer:v2:"));
      for (const key of ["freshbos:timer:v2", ...keys]) localStorage.setItem(key, held);
    },
    { clientId: client.sourceId },
  );
  await page.reload();
  await play.click();
  await expect(timer.getByRole("alert")).toContainText("00:15:30");

  const popout = await context.newPage();
  await popout.goto("/timer");
  const logged = popout.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/timeEntries"),
  );
  await popout.getByRole("button", { name: "Log Time" }).click();
  const created = (await (await logged).json()).data;
  expect(created.duration).toBe(960);
  expect(created.clientSourceId).toBe(client.sourceId);
  await popout.close();

  // First tab starts the entry whose play was pressed.
  await expect(timer.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(timer.getByLabel("Note")).toHaveValue(note);

  // Pressing play again on the entry already being resumed carries on without asking. Minimize the
  // timer first, as a person would: the open panel can sit over the row.
  await timer.getByTitle("Minimize").click();
  await play.click();
  await expect(timer.getByRole("alert")).toHaveCount(0);
  await expect(timer.getByLabel("Note")).toHaveValue(note);
  expect(entry.sourceId).toBeTruthy();
});

// Resuming an entry saves every change made to it in the panel, not only its time and note.
test("logging a resumed entry saves the client, project, service and Billable set in the timer", async ({
  page,
}) => {
  const from = await createClient(page);
  const to = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Resume project"),
    clientSourceId: to.sourceId,
    projectType: "hourly_rate",
  });
  const service = await create(page, "services", { name: uniq("Resume service") });
  const note = uniq("Resume edits");
  const entry = await create(page, "timeEntries", {
    clientSourceId: from.sourceId,
    duration: 3600,
    billable: true,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const saved = async () =>
    (await api(page, "GET", `/api/resources/timeEntries/${entry.sourceId}`)).data;
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const resume = async () => {
    await page.goto("/time-tracking");
    await page
      .getByRole("row")
      .filter({ hasText: note })
      .getByRole("button", { name: "Start or resume a timer for this entry" })
      .click();
    await expect(timer).toContainText("Resuming the entry on");
    await expect(timer).toContainText(/01:\d\d:0[1-9]/);
  };
  const log = async () => {
    await timer.getByRole("button", { name: "Log Time" }).click();
    await expect(page.getByText("Updated the entry on")).toBeVisible();
    // The open panel can sit over the row.
    await timer.getByTitle("Minimize").click();
  };

  const pickClient = async (name: string) => {
    await timer.getByRole("combobox", { name: "Client", exact: true }).click();
    await timer.getByRole("combobox", { name: "Search clients" }).fill(name);
    await timer.getByRole("option", { name }).click();
  };

  await resume();
  await pickClient(to.organization);
  await timer.getByLabel("Project").selectOption(project.sourceId);
  await timer.getByLabel("Service").selectOption(service.sourceId);
  await timer.getByLabel("Billable").uncheck();
  await log();
  expect(await saved()).toMatchObject({
    clientSourceId: to.sourceId,
    projectSourceId: project.sourceId,
    serviceSourceId: service.sourceId,
    billable: false,
    note,
  });

  // Taking the project and service off again is saved too.
  await resume();
  await timer.getByLabel("Project").selectOption("");
  await timer.getByLabel("Service").selectOption("");
  await log();
  expect(await saved()).toMatchObject({
    clientSourceId: to.sourceId,
    projectSourceId: null,
    serviceSourceId: null,
  });

  // Only what's changed in the timer is saved: an edit made elsewhere while it ran is kept.
  await resume();
  await api(page, "PUT", `/api/resources/timeEntries/${entry.sourceId}`, {
    serviceSourceId: service.sourceId,
  });
  await timer.getByLabel("Billable").check();
  await log();
  expect(await saved()).toMatchObject({ serviceSourceId: service.sourceId, billable: true });

  // But a new client takes the entry off a project of the old one that was put on it meanwhile.
  await resume();
  await api(page, "PUT", `/api/resources/timeEntries/${entry.sourceId}`, {
    projectSourceId: project.sourceId,
  });
  await pickClient(from.organization);
  await log();
  expect(await saved()).toMatchObject({ clientSourceId: from.sourceId, projectSourceId: null });
});

// "Apply to retainer" follows the entry when it's resumed, and a change to it is saved.
test("a resumed entry keeps its retainer setting, and the timer can change it", async ({
  page,
}) => {
  const client = await createClient(page);
  await create(page, "retainers", {
    clientSourceId: client.sourceId,
    title: uniq("Retainer"),
    amount: 1000,
    hoursBudget: 10,
    startDate: today(-1),
  });
  const note = uniq("Off the retainer");
  const entry = await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    duration: 3600,
    billable: true,
    applyToRetainer: false,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const onRetainer = async () =>
    Boolean(
      (await api(page, "GET", `/api/resources/timeEntries/${entry.sourceId}`)).data.rawJson
        .retainer_id,
    );
  expect(await onRetainer()).toBe(false);
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const apply = timer.getByLabel("Apply to retainer");
  for (const on of [false, true]) {
    await page.goto("/time-tracking");
    await page
      .getByRole("row")
      .filter({ hasText: note })
      .getByRole("button", { name: "Start or resume a timer for this entry" })
      .click();
    await expect(timer).toContainText(/01:\d\d:0[1-9]/);
    await expect(apply).not.toBeChecked();
    if (on) await apply.check();
    await timer.getByRole("button", { name: "Log Time" }).click();
    await expect(page.getByText("Updated the entry on")).toBeVisible();
    expect(await onRetainer()).toBe(on);
    // The open panel can sit over the row.
    await timer.getByTitle("Minimize").click();
  }
});

// An entry billed while its timer ran is refused with the reason, and the time stays in the timer.
test("logging a resumed entry that was billed meanwhile says why it can't change", async ({
  page,
}) => {
  const client = await createClient(page);
  const note = uniq("Billed meanwhile");
  const entry = await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    duration: 3600,
    billable: true,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  await page.goto("/time-tracking");
  await page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" })
    .click();
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  await expect(timer).toContainText(/01:00:0[1-9]/);
  await api(page, "PUT", `/api/resources/timeEntries/${entry.sourceId}`, { billed: true });
  await timer.getByLabel("Billable").uncheck();
  await timer.getByRole("button", { name: "Log Time" }).click();
  await expect(
    page.getByText(/This time is marked billed, so its billable flag can't change\./),
  ).toBeVisible();
  await expect(timer).toContainText("Resuming the entry on");
  await expect(timer).toContainText(/01:00:\d\d/);
});

// The entry was deleted while its timer ran: the time stays, and Log Time saves it as a new entry.
test("a resumed entry deleted meanwhile: the timer says so and logs its time as a new entry", async ({
  page,
}) => {
  const client = await createClient(page);
  const note = uniq("Deleted meanwhile");
  const entry = await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    duration: 3600,
    billable: true,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  await page.goto("/time-tracking");
  await page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" })
    .click();
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  await expect(timer).toContainText(/01:00:0[1-9]/);
  await api(page, "DELETE", `/api/resources/timeEntries/${entry.sourceId}`);

  await timer.getByRole("button", { name: "Log Time" }).click();
  await expect(timer).toContainText(
    /The entry on .+ is gone\. Log Time saves this time as a new entry\./,
  );
  await expect(page.getByRole("row").filter({ hasText: note })).toHaveCount(0);
  await expect(timer).toContainText(/01:00:\d\d/);
  await expect(timer.getByLabel("Note")).toHaveValue(note);

  const logged = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/timeEntries"),
  );
  await timer.getByRole("button", { name: "Log Time" }).click();
  expect((await (await logged).json()).data).toMatchObject({
    clientSourceId: client.sourceId,
    duration: 3600,
    billable: true,
    note,
  });
  await expect(timer).toContainText("00:00:00");
  await expect(timer).not.toContainText("is gone");
});

// The timer logs to the day its time started, or to the resumed entry's day, not the day the
// calendar shows: the message says which.
test("the timer says which day it logged to when the calendar shows another day", async ({
  page,
}) => {
  const dayLabel = (iso: string) =>
    new Date(iso).toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
  const past = today(-3);
  const note = uniq("Which day");
  await create(page, "timeEntries", {
    duration: 3600,
    billable: false,
    isLogged: true,
    note,
    startedAt: `${past}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const logTime = timer.getByRole("button", { name: "Log Time" });
  await page.goto("/time-tracking");

  await page.getByRole("button", { name: "Next period" }).click();
  await expect(page.getByText(dayLabel(today(1)), { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Start Timer" }).click();
  await logTime.click();
  await expect(
    page.getByText(`Logged 00:01:00 on ${dayLabel(today())}`, { exact: true }),
  ).toBeVisible();

  for (let i = 0; i < 4; i++) await page.getByRole("button", { name: "Previous period" }).click();
  await page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" })
    .click();
  await page.getByRole("button", { name: `Resume Timer on ${dayLabel(past)}` }).click();
  await page.getByRole("button", { name: "Today", exact: true }).click();
  await logTime.click();
  await expect(
    page.getByText(`Updated the entry on ${dayLabel(past)} to 01:00:00`, { exact: true }),
  ).toBeVisible();
});

// Time logged from the timer in one tab shows in the other open tabs without a reload.
test("an entry logged in one tab shows in another open tab", async ({ page, context }) => {
  const note = uniq("Other tab");
  await page.goto("/time-tracking");
  await expect(page.getByRole("button", { name: "New Entry" }).first()).toBeVisible();
  const other = await context.newPage();
  await other.goto("/timer");
  await other.getByLabel("Note").fill(note);
  await other.getByRole("button", { name: "Start", exact: true }).click();
  await expect(other.getByRole("button", { name: "Log Time" })).toBeEnabled();
  await other.getByRole("button", { name: "Log Time" }).click();
  await expect(other.getByText(/^Logged /)).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: note })).toBeVisible();
});

// Billable follows the client and project in the timer until set by hand; then it stays as set.
test("Billable set by hand in the timer stays when the client or project changes", async ({
  page,
}) => {
  const [first, second] = [await createClient(page), await createClient(page)];
  const flat = await create(page, "projects", {
    title: uniq("Timer flat"),
    clientSourceId: first.sourceId,
    projectType: "fixed_price",
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  const billable = timer.getByLabel("Billable");
  const pick = async (name: string) => {
    await timer.getByRole("combobox", { name: "Client", exact: true }).click();
    await timer.getByRole("combobox", { name: "Search clients" }).fill(name);
    await timer.getByRole("option", { name }).click();
  };

  await page.goto("/timer");
  await expect(billable).not.toBeChecked();
  await pick(first.organization);
  await expect(billable).toBeChecked();
  await timer.getByLabel("Project").selectOption(flat.sourceId);
  await expect(billable).not.toBeChecked();
  await timer.getByLabel("Project").selectOption("");
  await expect(billable).toBeChecked();

  // Unchecked by hand, it stays unchecked when the client changes.
  await billable.uncheck();
  await pick(second.organization);
  await expect(billable).not.toBeChecked();
  await pick(first.organization);
  await expect(billable).not.toBeChecked();

  // Checked by hand, it stays checked when choosing a flat-rate project.
  await billable.check();
  await timer.getByLabel("Project").selectOption(flat.sourceId);
  await expect(billable).toBeChecked();

  // Resetting starts over: Billable follows the client again.
  await billable.uncheck();
  await timer.getByRole("button", { name: "Start", exact: true }).click();
  await expect(timer.getByRole("button", { name: "Pause" })).toBeVisible();
  await timer.getByTitle("Reset Timer").click();
  await pick(second.organization);
  await expect(billable).toBeChecked();
});

// Running/paused timers persist on the server so they follow the signed-in user across browsers
// and devices, stay isolated per team member, and clear cleanly when logged (#695).
test("a running timer syncs across browsers for the same user and stays hidden from teammates", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Synced Project"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
  });
  const service = await create(page, "services", { name: uniq("Synced Service") });
  const note1 = uniq("Cross-device work");
  const note2 = uniq("Updated on desktop");

  // Device 1: start a timer with client, project, service, and note.
  const timer1 = page.getByRole("complementary", { name: "Time Tracking Timer" });
  await page.goto("/time-tracking");
  await page.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("button", { name: "Open Floating Timer" }).click();
  await expect(timer1).toBeVisible();
  await timer1.getByRole("combobox", { name: "Client", exact: true }).click();
  await timer1.getByRole("combobox", { name: "Search clients" }).fill(client.organization);
  await timer1.getByRole("option", { name: client.organization }).click();
  await timer1.getByLabel("Project").selectOption(project.sourceId);
  await timer1.getByLabel("Service").selectOption(service.sourceId);
  await timer1.getByLabel("Note").fill(note1);

  const savedStart = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().endsWith("/api/timer") && r.ok(),
  );
  await timer1.getByRole("button", { name: "Start", exact: true }).click();
  await savedStart;
  await expect(timer1.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(timer1).toContainText(/00:00:0[1-9]/);

  // Device 2: completely separate browser context with empty localStorage, signed in fresh as the same user.
  const device2Ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const device2 = await device2Ctx.newPage();
  await device2.goto("/login");
  await device2.getByLabel("Email or username").fill(timerOwner.email);
  await device2.getByLabel("Password").fill(timerOwner.password);
  await device2.getByRole("button", { name: "Sign in" }).click();
  await expect(device2.getByRole("button", { name: "Account menu" })).toBeVisible();

  const timer2 = device2.getByRole("complementary", { name: "Time Tracking Timer" });
  await expect(timer2).toBeVisible();
  await expect(timer2.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(timer2.getByLabel("Note")).toHaveValue(note1);
  await expect(timer2.getByLabel("Project")).toHaveValue(project.sourceId);
  await expect(timer2.getByLabel("Service")).toHaveValue(service.sourceId);

  // Device 3: a different team member in the same business does NOT see the owner's running timer.
  const teammate = await newLogin(page, browser, {
    role: "employee",
    name: firstName("Mate"),
    businessId: "primary",
  });
  await teammate.page.goto("/time-tracking");
  await expect(
    teammate.page.getByRole("complementary", { name: "Time Tracking Timer" }),
  ).toHaveCount(0);
  expect((await api(teammate.page, "GET", "/api/timer")).data).toBeNull();
  await teammate.context.close();

  // Device 1: edit the note and pause -> Device 2 picks up the pause and updated note.
  await timer1.getByLabel("Note").fill(note2);
  const savedPause = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().endsWith("/api/timer") && r.ok(),
  );
  await timer1.getByRole("button", { name: "Pause" }).click();
  await savedPause;

  await device2.reload();
  await expect(timer2).toBeVisible();
  await expect(timer2.getByRole("button", { name: "Resume" })).toBeVisible();
  await expect(timer2.getByLabel("Note")).toHaveValue(note2);

  // Device 1: log the timer -> server timer clears and Device 2 sees the logged entry and cleared timer.
  const logged = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/timeEntries"),
  );
  const cleared = page.waitForResponse(
    (r) => r.request().method() === "DELETE" && r.url().endsWith("/api/timer") && r.ok(),
  );
  await timer1.getByRole("button", { name: "Log Time" }).click();
  expect((await (await logged).json()).data.duration).toBe(60);
  await cleared;

  await device2.goto("/time-tracking");
  await expect(device2.getByRole("row").filter({ hasText: note2 })).toBeVisible();
  expect((await api(device2, "GET", "/api/timer")).data).toBeNull();
  await device2Ctx.close();
});

// The notifications dropdown sits above the floating timer panel when both are open (#695).
test("open notifications dropdown renders above the floating timer panel", async ({ page }) => {
  // Short viewport so the notifications menu and the floating timer panel overlap vertically.
  await page.setViewportSize({ width: 1280, height: 520 });
  // Create a couple of entries so the notifications dropdown has rows and tall height.
  for (let i = 0; i < 3; i += 1) {
    await create(page, "timeEntries", {
      duration: 1800,
      billable: false,
      isLogged: true,
      note: uniq(`Notif overlap ${i}`),
      startedAt: `${today()}T12:00:00`,
    });
  }
  await page.goto("/time-tracking");
  await page.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("button", { name: "Open Floating Timer" }).click();
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  await expect(timer).toBeVisible();

  await page.getByRole("button", { name: /Notifications/i }).click();
  const menu = page.locator(".menu.notif-menu");
  await expect(menu).toBeVisible();

  const stacking = await page.evaluate(() => {
    const menuEl = document.querySelector(".menu.notif-menu") as HTMLElement | null;
    const timerEl = document.querySelector(".ui-floating-timer") as HTMLElement | null;
    const topbarEl = document.querySelector(".topbar") as HTMLElement | null;
    if (!menuEl || !timerEl || !topbarEl) return null;
    const m = menuEl.getBoundingClientRect();
    const t = timerEl.getBoundingClientRect();
    const overlapLeft = Math.max(m.left, t.left);
    const overlapRight = Math.min(m.right, t.right);
    const overlapTop = Math.max(m.top, t.top);
    const overlapBottom = Math.min(m.bottom, t.bottom);
    const topbarZ = Number(getComputedStyle(topbarEl).zIndex);
    const timerZ = Number(getComputedStyle(timerEl).zIndex);
    let menuAboveAtOverlap = false;
    if (overlapRight > overlapLeft && overlapBottom > overlapTop) {
      const hit = document.elementsFromPoint(
        (overlapLeft + overlapRight) / 2,
        (overlapTop + overlapBottom) / 2,
      );
      const menuIdx = hit.findIndex((el) => el === menuEl || menuEl.contains(el));
      const timerIdx = hit.findIndex((el) => el === timerEl || timerEl.contains(el));
      menuAboveAtOverlap = menuIdx !== -1 && (timerIdx === -1 || menuIdx < timerIdx);
    }
    return {
      topbarZ,
      timerZ,
      hasOverlap: overlapRight > overlapLeft && overlapBottom > overlapTop,
      menuAboveAtOverlap,
    };
  });

  expect(stacking).not.toBeNull();
  expect(stacking!.topbarZ).toBeGreaterThan(stacking!.timerZ);
  expect(stacking!.hasOverlap).toBe(true);
  expect(stacking!.menuAboveAtOverlap).toBe(true);
});
