import type { Request } from "@playwright/test";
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

// Timer saves on their way to the server. A test that closes a tab itself waits for them first: the
// browser never reports the end of a closed tab's save.
const saves = new Set<Request>();
const savesDone = () => expect.poll(() => saves.size).toBe(0);

const test = baseTest.extend({
  context: async ({ browser }, provide) => {
    const ctx = await browser.newContext({ storageState: timerState });
    // The tests share one login, so its timer has to be gone before the next test, and a save landing
    // after the DELETE brings it back. So: no new saves (a closing page sends the one it was holding),
    // let those on their way finish, close the pages, then delete.
    saves.clear();
    ctx.on("request", (r) => {
      if (r.method() === "PUT" && r.url().endsWith("/api/timer")) saves.add(r);
    });
    ctx.on("requestfinished", (r) => saves.delete(r));
    ctx.on("requestfailed", (r) => saves.delete(r));
    await provide(ctx);
    await ctx.setOffline(true);
    await savesDone();
    for (const page of ctx.pages()) await page.close();
    await api(ctx.request, "DELETE", "/api/timer");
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
      const keys = Object.keys(localStorage).filter((k) => k.startsWith("bosbooks:timer:v2:"));
      for (const key of ["bosbooks:timer:v2", ...keys]) localStorage.setItem(key, held);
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
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("bosbooks:timer:v2:"));
    for (const key of ["bosbooks:timer:v2", ...keys]) localStorage.setItem(key, held);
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
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("bosbooks:timer:v2:"));
    for (const key of ["bosbooks:timer:v2", ...keys]) localStorage.setItem(key, held);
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
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("bosbooks:timer:v2:"));
    for (const key of ["bosbooks:timer:v2", ...keys]) localStorage.setItem(key, held);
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
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("bosbooks:timer:v2:"));
    for (const key of ["bosbooks:timer:v2", ...keys]) localStorage.setItem(key, held);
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
      const keys = Object.keys(localStorage).filter((k) => k.startsWith("bosbooks:timer:v2:"));
      for (const key of ["bosbooks:timer:v2", ...keys]) localStorage.setItem(key, held);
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

  // First tab starts the entry whose play was pressed. Only then close the pop-out: closed at once,
  // it may not have cleared the shared timer yet.
  await expect(timer.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(timer.getByLabel("Note")).toHaveValue(note);
  await savesDone();
  await popout.close();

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
    await expect(timer.getByLabel("Note")).toHaveValue(note);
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
    await expect(timer.getByLabel("Note")).toHaveValue(note);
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
  await expect(timer.getByLabel("Note")).toHaveValue(note);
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
  await expect(timer.getByLabel("Note")).toHaveValue(note);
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

  // Minimize the timer, as a person would: the open panel can sit over the entry's row.
  await timer.getByTitle("Minimize").click();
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

// Logging in one tab clears the timer on the server while another tab already starts the next one.
// When that clear arrived last, it took the new timer with it, which vanished at the next sync.
test("a timer started as another tab logs its time isn't cleared with it", async ({
  page,
  context,
}) => {
  const note = uniq("Next up");
  await create(page, "timeEntries", {
    duration: 3600,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  await page.goto("/time-tracking");
  await page.evaluate(() => {
    const held = JSON.stringify({ running: false, elapsedSec: 930, startedAtMs: null });
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("bosbooks:timer:v2:"));
    for (const key of ["bosbooks:timer:v2", ...keys]) localStorage.setItem(key, held);
  });
  await page.reload();
  await page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" })
    .click();
  await expect(timer.getByRole("alert")).toContainText("00:15:30");

  const other = await context.newPage();
  await other.route("**/api/timer", async (route) => {
    if (route.request().method() === "DELETE") await new Promise((r) => setTimeout(r, 1500));
    await route.continue();
  });
  await other.goto("/timer");
  const onTimer = (r: Request, method: string) =>
    r.method() === method && r.url().endsWith("/api/timer");
  const cleared = other.waitForResponse((r) => onTimer(r.request(), "DELETE"));
  const started = page.waitForResponse(
    (r) => onTimer(r.request(), "PUT") && r.request().postDataJSON().note === note,
  );
  await other.getByRole("button", { name: "Log Time" }).click();
  await Promise.all([cleared, started]);
  await other.close();

  const synced = page.waitForResponse((r) => onTimer(r.request(), "GET"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  expect((await (await synced).json()).data?.note).toBe(note);
  await expect(timer.getByRole("button", { name: "Pause" })).toBeVisible();
  await expect(timer.getByLabel("Note")).toHaveValue(note);
});

test("refocusing during a slow reset doesn't bring the old timer back", async ({
  page,
  context,
}) => {
  await page.goto("/timer");
  const saved = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().endsWith("/api/timer"),
  );
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await saved;
  const other = await context.newPage();
  await other.goto("/timer");
  await expect(other.getByRole("button", { name: "Pause" })).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  await page.route("**/api/timer", async (route) => {
    if (route.request().method() === "DELETE") await held;
    await route.continue();
  });
  const cleared = page.waitForResponse(
    (r) => r.request().method() === "DELETE" && r.url().endsWith("/api/timer"),
  );
  await page.getByTitle("Reset Timer").click();
  const start = other.getByRole("button", { name: "Start", exact: true });
  try {
    await expect(start).toBeVisible();
    const pulled = other.waitForResponse(
      (r) => r.request().method() === "GET" && r.url().endsWith("/api/timer"),
    );
    await other.evaluate(() => window.dispatchEvent(new Event("focus")));
    await (await pulled).finished();
    await other.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 50))),
    );
  } finally {
    release();
  }
  await cleared;
  await expect(start).toBeVisible({ timeout: 2000 });
});

test("leaving the pop-out after resetting doesn't let an earlier save bring the timer back", async ({
  page,
  context,
}) => {
  await page.goto("/timer");
  const other = await context.newPage();
  await other.goto("/timer");
  await expect(other.getByRole("button", { name: "Start", exact: true })).toBeVisible();

  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  await page.route("**/api/timer", async (route) => {
    if (route.request().method() === "PUT") await held;
    await route.continue();
  });
  const saving = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/api/timer"));
  const saved = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().endsWith("/api/timer"),
  );
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await saving;
  try {
    await other.getByTitle("Reset Timer").click();
    await expect(page.getByRole("button", { name: "Start", exact: true })).toBeVisible();
    await other.goto("about:blank");
  } finally {
    release();
  }
  await saved;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect
    .poll(async () => (await api(page, "GET", "/api/timer")).data, { timeout: 3000 })
    .toBeNull();
});

test("the timer still saves when the browser refuses a lock", async ({ page }) => {
  await page.goto("/timer");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "locks", {
      value: { request: () => Promise.reject(new DOMException("Unavailable", "SecurityError")) },
    });
  });
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect
    .poll(async () => (await api(page, "GET", "/api/timer")).data?.running, { timeout: 3000 })
    .toBe(true);
});

test("a reset that couldn't reach the server is sent again", async ({ page }) => {
  await page.goto("/timer");
  const saved = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().endsWith("/api/timer"),
  );
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await saved;
  let failed = false;
  await page.route("**/api/timer", async (route) => {
    if (route.request().method() !== "DELETE" || failed) return route.continue();
    failed = true;
    await route.abort();
  });
  const lost = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/api/timer"));
  await page.getByTitle("Reset Timer").click();
  await lost;
  await expect
    .poll(
      async () => {
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        return (await api(page, "GET", "/api/timer")).data;
      },
      { timeout: 5000 },
    )
    .toBeNull();
  await expect(page.getByRole("button", { name: "Start", exact: true })).toBeVisible();
});

test("a reset sent again leaves a timer started on another device since", async ({ page }) => {
  await page.goto("/timer");
  const saved = page.waitForResponse(
    (r) => r.request().method() === "PUT" && r.url().endsWith("/api/timer"),
  );
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await saved;
  await page.route("**/api/timer", (route) =>
    route.request().method() === "DELETE" ? route.abort() : route.continue(),
  );
  const lost = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/api/timer"));
  await page.getByTitle("Reset Timer").click();
  await lost;
  // The other device starts its timer after this tab has asked the server, before it clears.
  const note = uniq("Other device");
  await page.route("**/api/timer?updatedAtMs=*", async (route) => {
    await api(page, "PUT", "/api/timer", {
      running: true,
      elapsedSec: 0,
      startedAtMs: Date.now(),
      note,
    });
    await route.continue();
  });
  const again = page.waitForResponse((r) => r.url().includes("/api/timer?updatedAtMs="));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await again;
  expect((await api(page, "GET", "/api/timer")).data?.note).toBe(note);
});

test("a stalled timer response doesn't block another tab's reset", async ({ page, context }) => {
  await page.goto("/timer");
  const other = await context.newPage();
  await other.goto("/timer");
  await expect(other.getByRole("button", { name: "Start", exact: true })).toBeVisible();
  await page.evaluate(() => {
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => timeout(Math.min(ms, 1000));
  });
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  await page.route("**/api/timer", async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  try {
    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect.poll(async () => (await api(page, "GET", "/api/timer")).data?.running).toBe(true);
    await other.getByTitle("Reset Timer").click();
    await expect
      .poll(async () => (await api(page, "GET", "/api/timer")).data, { timeout: 4000 })
      .toBeNull();
  } finally {
    release();
  }
});

// Two tabs share one timer through localStorage (#1245): a tab that receives the timer from
// another must never write that copy back. If it did, a slow tab could put an older note over the
// one being typed, and letters would vanish.
test("a second tab never writes back the timer it received from another tab", async ({
  page,
  context,
}) => {
  const note = uniq("Two tabs");
  await page.goto("/timer");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();

  const other = await context.newPage();
  // Record every timer write the second tab makes (before the app loads).
  await other.addInitScript(() => {
    const w = window as unknown as { __timerWrites: string[] };
    w.__timerWrites = [];
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key.startsWith("bosbooks:timer:v2")) w.__timerWrites.push(value);
      return setItem.call(this, key, value);
    };
  });
  await other.goto("/timer");
  await expect(other.getByRole("button", { name: "Pause" })).toBeVisible();

  // Type in the first tab, a letter at a time, as a person does.
  await page.getByLabel("Note").pressSequentially(note);
  await expect(page.getByLabel("Note")).toHaveValue(note);
  // The second tab shows it...
  await expect(other.getByLabel("Note")).toHaveValue(note);
  // ...and wrote none of the copies it received back to storage.
  await other.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50))));
  const echoed = await other.evaluate(
    () => (window as unknown as { __timerWrites: string[] }).__timerWrites,
  );
  expect(echoed).toEqual([]);
  await other.close();
});

// Letters typed in another tab can arrive faster than React runs its effects: the second copy lands
// after the first is on screen and before its effects ran. The tab took the first for a change of its
// own, wrote it back, and could stay on that half-typed note.
test("copies from another tab in quick succession are never written back", async ({ page }) => {
  await page.goto("/timer");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  const stored = () =>
    page.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith("bosbooks:timer:v2"))!;
      return JSON.parse(localStorage.getItem(key)!) as { syncedToServer?: boolean };
    });
  await expect.poll(async () => (await stored()).syncedToServer).toBe(true);

  await page.evaluate(() => {
    const w = window as unknown as { __timerWrites: string[] };
    w.__timerWrites = [];
    const key = Object.keys(localStorage).find((k) => k.startsWith("bosbooks:timer:v2"))!;
    const { rev, ...timer } = JSON.parse(localStorage.getItem(key)!) as { rev: number };
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k: string, value: string) {
      if (k === key) w.__timerWrites.push(JSON.parse(value).note);
      return setItem.call(this, k, value);
    };
    const receive = (note: string, step: number) => {
      const oldValue = localStorage.getItem(key);
      const newValue = JSON.stringify({ ...timer, note, rev: rev + step, tabId: "other" });
      setItem.call(localStorage, key, newValue);
      window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue }));
    };
    const note = document.querySelector("#timer-note")!;
    // Runs as soon as the first copy is on screen, before React's effects for it.
    new MutationObserver((_, observer) => {
      observer.disconnect();
      receive("Two tabs", 2);
    }).observe(note, { childList: true, characterData: true, subtree: true });
    receive("Two t", 1);
  });
  await expect(page.getByLabel("Note")).toHaveValue("Two tabs");
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50))));
  expect(
    await page.evaluate(() => (window as unknown as { __timerWrites: string[] }).__timerWrites),
  ).toEqual([]);
});

test("checking Billable as the second copy appears saves the whole note", async ({ page }) => {
  await page.goto("/timer");
  await page.getByLabel("Note").fill("Draft");
  const saved = page.waitForRequest((r) => r.method() === "PUT" && r.url().endsWith("/api/timer"));
  await page.getByLabel("Billable").evaluate((checkbox: HTMLInputElement) => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("bosbooks:timer:v2"))!;
    const timer = JSON.parse(localStorage.getItem(key)!) as { rev: number };
    const receive = (note: string) => {
      const oldValue = localStorage.getItem(key);
      const newValue = JSON.stringify({
        ...timer,
        elapsedSec: 60,
        note,
        rev: ++timer.rev,
        tabId: "other",
      });
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue }));
    };
    const note = document.querySelector<HTMLTextAreaElement>("#timer-note")!;
    // Deliver each action as soon as the previous note is visible, before its passive effects.
    new MutationObserver((_, observer) => {
      if (note.value === "Two t") return receive("Two tabs");
      observer.disconnect();
      checkbox.click();
    }).observe(note, { childList: true, characterData: true, subtree: true });
    receive("Two t");
  });
  expect((await saved).postDataJSON()).toMatchObject({ note: "Two tabs", billable: true });
  await expect(page.getByLabel("Note")).toHaveValue("Two tabs");
});

test("queued timer writes keep the winning note in either order", async ({ page }) => {
  await page.goto("/timer");
  await page.getByLabel("Note").fill("Draft");
  const saved = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("bosbooks:timer:v2"))!;
    const timer = JSON.parse(localStorage.getItem(key)!) as { rev: number };
    // Both writes happened before this tab got either event.
    const write = (note: string, rev: number, tabId: string) => {
      const oldValue = localStorage.getItem(key);
      const newValue = JSON.stringify({ ...timer, note, rev, tabId });
      localStorage.setItem(key, newValue);
      return new StorageEvent("storage", { key, oldValue, newValue });
    };
    const deliver = (first: StorageEvent, second: StorageEvent) => {
      window.dispatchEvent(first);
      window.dispatchEvent(second);
      return JSON.parse(localStorage.getItem(key)!).note;
    };
    const rev = timer.rev;
    return [
      deliver(write("Old", 0, "a"), write("New", rev + 1, "0")),
      deliver(write("Full note", rev + 4, "0"), write("Full n", rev + 3, "a")),
      // Repairing the late write must leave the next revision free for the writer's next letter.
      deliver(write("Full note!", rev + 5, "0"), write("Full n", rev + 3, "a")),
      deliver(write("Last word", rev + 6, "z"), write("Last", rev + 6, "y")),
    ];
  });
  expect(saved).toEqual(["New", "Full note", "Full note!", "Last word"]);
  await expect(page.getByLabel("Note")).toHaveValue("Last word");
});

test("an older copy of the timer from another tab doesn't undo newer typing", async ({ page }) => {
  const note = uniq("Newer note");
  await page.goto("/timer");
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await page.getByLabel("Note").fill(note);
  await expect(page.getByLabel("Note")).toHaveValue(note);

  // Another tab's write of an older note lands late (a slow pop-out): its revision is older.
  const kept = await page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("bosbooks:timer:v2"))!;
    const current = localStorage.getItem(key)!;
    const parsed = JSON.parse(current) as { note: string; rev: number };
    const stale = JSON.stringify({ ...parsed, note: parsed.note.slice(0, 3), rev: 0, tabId: "z" });
    localStorage.setItem(key, stale);
    window.dispatchEvent(new StorageEvent("storage", { key, oldValue: current, newValue: stale }));
    return { key };
  });

  // The tab keeps the newer note, and puts it back in storage for every other tab.
  await expect(page.getByLabel("Note")).toHaveValue(note);
  await expect
    .poll(() =>
      page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}").note, kept.key),
    )
    .toBe(note);

  // A newer copy from another tab is still taken, as before (#275).
  const newer = `${note} and more`;
  await page.evaluate(
    ({ key, newer }) => {
      const current = localStorage.getItem(key)!;
      const parsed = JSON.parse(current) as { rev: number };
      const next = JSON.stringify({ ...parsed, note: newer, rev: parsed.rev + 1, tabId: "z" });
      localStorage.setItem(key, next);
      window.dispatchEvent(new StorageEvent("storage", { key, oldValue: current, newValue: next }));
    },
    { key: kept.key, newer },
  );
  await expect(page.getByLabel("Note")).toHaveValue(newer);
});

test("new timer from billed time uses the service's current setting", async ({ page }) => {
  const client = await createClient(page);
  const service = await create(page, "services", { name: uniq("Travel"), billable: true });
  const note = uniq("Travel time");
  const entry = await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    serviceSourceId: service.sourceId,
    duration: 3600,
    billable: true,
    isLogged: true,
    note,
    startedAt: `${today()}T12:00:00`,
  });
  await api(page, "POST", `/api/resources/timeEntries/${entry.sourceId}/actions/mark_billed`, {});
  await api(page, "PUT", `/api/resources/services/${service.sourceId}`, { billable: false });
  await page.goto("/time-tracking");
  await page
    .getByRole("row")
    .filter({ hasText: note })
    .getByRole("button", { name: "Start or resume a timer for this entry" })
    .click();
  const timer = page.getByRole("complementary", { name: "Time Tracking Timer" });
  await expect(timer.getByLabel("Service")).toHaveValue(service.sourceId);
  await expect(timer.getByLabel("Billable")).not.toBeChecked();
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
