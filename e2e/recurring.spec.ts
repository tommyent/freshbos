import { api, create, createClient, expect, pickClient, test, today, uniq } from "./helpers";

test("going from one template straight to another from the bell, then saving", async ({ page }) => {
  const client = await createClient(page);
  const template = (name: string) =>
    create(page, "recurringProfiles", {
      clientSourceId: client.sourceId,
      frequency: "m",
      nextDate: "2099-01-01",
      lines: [{ name, qty: 1, unitCost: 100 }],
    });
  const items = [await template("First retainer"), await template("Second retainer")].map(
    ({ sourceId }, i) => ({
      id: `template-${i}`,
      title: `Template ${i + 1} couldn't create its invoice`,
      message: "",
      read: true,
      createdAt: new Date().toISOString(),
      linkUrl: `/recurring-templates/${sourceId}/edit`,
    }),
  );
  await page.route(/\/api\/notifications(\?.*)?$/, (route) =>
    route.fulfill({ json: { data: items, unreadCount: 0, unseenCount: 0 } }),
  );
  const open = async (title: string) => {
    await page.getByRole("button", { name: /^Notifications/ }).click();
    await page.locator(".notif-item").filter({ hasText: title }).click();
  };
  const item = page.getByRole("combobox", { name: "Item name" });

  await page.goto("/");
  await open("Template 1");
  await expect(item).toHaveValue("First retainer");
  await open("Template 2");
  await expect(item).toHaveValue("Second retainer");
  await page.getByRole("textbox", { name: "Rate" }).fill("250");
  const saved = page.waitForResponse(
    (r) => r.url().includes("/api/resources/recurringProfiles/") && r.request().method() === "PUT",
  );
  await page.getByRole("button", { name: "Save Recurring Template" }).click();
  const res = await saved;
  expect(res.url()).toContain(`/${items[1].linkUrl.split("/")[2]}`);
  expect(res.status(), `saving the second template answered ${res.status()}`).toBe(200);
});

test("recurring template: create, pause and resume", async ({ page }) => {
  const client = await createClient(page);

  await page.goto("/recurring-templates/new");
  await pickClient(page, client.organization);
  await page.getByRole("combobox", { name: "Item name" }).fill("Monthly retainer");
  await page.getByRole("textbox", { name: "Rate" }).fill("750");
  await page.getByRole("radio", { name: "Save it as a draft for me to review and send" }).check();
  await expect(page.getByRole("main")).toContainText("$750.00");
  await page.getByRole("button", { name: "Save Recurring Template" }).click();
  // Its issue date is today, so the first invoice is made right away, as a draft.
  await expect(page.getByText("Generated a draft invoice from the template.")).toBeVisible();
  await expect(page.getByRole("main")).toContainText("This invoice is currently in draft.");
  await expect(page.getByRole("main")).toContainText(client.organization);

  await page.goto("/recurring-templates");
  await expect(page.getByRole("main")).toContainText(
    "active monthly recurring revenue (before tax)",
  );
  const row = page.getByRole("row").filter({ hasText: client.organization });
  await expect(row).toContainText(/Monthly/);
  await expect(row).toContainText(/\$750\.00 USD\s*Active/);

  const templateStatus = async () => {
    const { data } = await api(page, "GET", "/api/resources/recurringProfiles");
    return data.find((t: any) => t.clientSourceId === client.sourceId)?.status;
  };

  await row.hover();
  await row.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("menuitem", { name: "Pause" }).click();
  await expect(row).toContainText(/Paused/);
  await expect.poll(templateStatus).toMatch(/paused|disabled/i);

  await row.hover();
  await row.getByRole("button", { name: "More Actions" }).click();
  await page.getByRole("menuitem", { name: "Resume" }).click();
  await expect(row).toContainText(/Active/);
  await expect.poll(templateStatus).toMatch(/active/i);
});

test("a new template is due on the picked client's payment terms, until days are typed", async ({
  page,
}) => {
  const clientOnTerms = async (paymentTermsDays: number) => {
    const client = await createClient(page);
    await api(page, "PUT", `/api/resources/clients/${client.sourceId}`, { paymentTermsDays });
    return client;
  };
  const sixty = await clientOnTerms(60);
  const fifteen = await clientOnTerms(15);
  const standard = await createClient(page);
  const due = page.getByRole("textbox", { name: "Payment due (days after issue)" });
  const changeTo = async (client: { organization: string }) => {
    await page.getByRole("button", { name: "Remove Client" }).click();
    await pickClient(page, client.organization);
  };

  // New Recurring Template, and "Make Recurring" on a new invoice.
  for (const path of ["/recurring-templates/new", "/invoices/new"]) {
    await page.goto(path);
    if (path === "/invoices/new") await page.getByText("Make Recurring", { exact: true }).click();
    await expect(due).toHaveValue("30");
    await pickClient(page, sixty.organization);
    await expect(due).toHaveValue("60");
    // Another setting changed in between doesn't fix the days.
    await page.getByRole("radio", { name: "Save it as a draft for me to review and send" }).check();
    await changeTo(fifteen);
    await expect(due).toHaveValue("15");
    await changeTo(standard);
    await expect(due).toHaveValue("30");
    // Days typed by hand stay, whoever is picked next.
    await due.fill("45");
    await changeTo(sixty);
    await expect(due).toHaveValue("45");
  }

  // What the page says is what the template keeps.
  await page.goto("/recurring-templates/new");
  await pickClient(page, sixty.organization);
  await page.getByRole("combobox", { name: "Item name" }).fill("Monthly retainer");
  await page.getByRole("textbox", { name: "Rate" }).fill("750");
  await page.getByRole("radio", { name: "Save it as a draft for me to review and send" }).check();
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/api/resources/recurringProfiles") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Save Recurring Template" }).click();
  expect((await saved).request().postDataJSON().dueOffsetDays).toBe(60);
});

test("Make Recurring on a sent invoice bills nothing twice", async ({ page }) => {
  const client = await createClient(page);
  const entry = await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    duration: 10 * 3600,
    billable: true,
    startedAt: `${today()}T09:00:00`,
    isLogged: true,
  });
  const invoice = await create(page, "invoices", {
    clientSourceId: client.sourceId,
    createDate: today(),
    status: "sent",
    lines: [
      { name: "Hosting", qty: 1, unitCost: 50 },
      { name: "Website, 10 hours", qty: 10, unitCost: 100, modernTimeEntries: [entry.sourceId] },
      { name: "Logo", qty: 1, unitCost: 500, flatRate: "full" },
      // Written off on this invoice only.
      { name: "Bad Debt", qty: 1, unitCost: -20, description: "Written off as uncollectible" },
    ],
  });
  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await page.getByText("Make Recurring", { exact: true }).click();

  // The hours and the flat price were billed once, so only the hosting is repeated.
  const item = page.getByRole("combobox", { name: "Item name" });
  await expect(item).toHaveCount(1);
  await expect(item).toHaveValue("Hosting");
  await expect(page.getByRole("note").filter({ hasText: "2 lines" })).toContainText("left off");
  await expect(page.getByLabel("Add the client's unbilled time")).toBeChecked();
  await expect(page.getByLabel("Add the client's unbilled expenses")).not.toBeChecked();

  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/api/resources/recurringProfiles") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Save Recurring Template" }).click();
  const body = (await saved).request().postDataJSON();
  expect(body.lines.map((l: { name: string }) => l.name)).toEqual(["Hosting"]);
  expect(body.unbilled).toMatchObject({ time: true, expenses: false });
  // It starts a month after the invoice it came from, so no second invoice goes out today.
  expect(body.nextDate > today(27)).toBe(true);
  await expect(page).toHaveURL(/\/recurring-templates$/);
  const { data } = await api(
    page,
    "GET",
    `/api/resources/invoices?clientSourceId=${client.sourceId}`,
  );
  expect(data).toHaveLength(1);
});

test("Make Recurring on a new invoice shows what the template will bill", async ({ page }) => {
  const client = await createClient(page);
  const hourly = await create(page, "projects", {
    title: uniq("Website"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rate: 130,
  });
  await create(page, "projects", {
    title: uniq("Logo"),
    clientSourceId: client.sourceId,
    projectType: "fixed_price",
    fixedPriceAmount: 425,
  });
  await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    projectSourceId: hourly.sourceId,
    duration: 3600,
    billable: true,
    startedAt: `${today()}T09:00:00`,
    isLogged: true,
  });
  await page.goto("/invoices/new");
  await pickClient(page, client.organization);
  await page.getByRole("button", { name: /Unbilled Time/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Add 2 Lines" }).click();
  const main = page.getByRole("main");
  await expect(main).toContainText("$555.00");

  const recurring = page.getByText("Make Recurring", { exact: true });
  const save = page.getByRole("button", { name: "Save Recurring Template" });
  const time = page.getByLabel("Add the client's unbilled time");
  const note = page.getByRole("note").filter({ hasText: "2 lines" });
  await recurring.click();
  await expect(note).toContainText("flat price needs an invoice of its own");
  await expect(main).not.toContainText("$555.00");
  await expect(time).toBeChecked();
  // Off again, the lines are back.
  await recurring.click();
  await expect(note).toBeHidden();
  await expect(main).toContainText("$555.00");
  await recurring.click();

  await time.uncheck();
  await save.click();
  await expect(page.getByText(/^Add a line, or turn on/)).toBeVisible();
  // The person's own choice stays, whatever the switch would turn on.
  await recurring.click();
  await recurring.click();
  await expect(time).not.toBeChecked();
  await time.check();
  await page.getByRole("combobox", { name: "Item name" }).fill(" ");
  await page.getByRole("radio", { name: "Save it as a draft for me to review and send" }).check();
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/api/resources/recurringProfiles") && r.request().method() === "POST",
  );
  await save.click();
  const template = (await (await saved).json()).data;
  expect(Number(template.amount)).toBe(0);
  // Today's invoice bills the hour, once.
  await expect(page.getByText("Generated a draft invoice from the template.")).toBeVisible();
  const { data } = await api(
    page,
    "GET",
    `/api/resources/invoices?clientSourceId=${client.sourceId}`,
  );
  expect(data.map((i: { amount: string }) => Number(i.amount))).toEqual([130]);
});

test("Make Recurring takes back what it turned on, and leaves the schedule out", async ({
  page,
}) => {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Website"),
    clientSourceId: client.sourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rate: 130,
  });
  await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    projectSourceId: project.sourceId,
    duration: 3600,
    billable: true,
    startedAt: `${today()}T09:00:00`,
    isLogged: true,
  });
  await page.goto("/invoices/new");
  await pickClient(page, client.organization);
  await page.getByRole("combobox", { name: "Item name" }).fill("Dues");
  await page.getByLabel("Rate").first().fill("50");
  await page.getByRole("button", { name: /Unbilled Time/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Add 1 Line" }).click();
  await page.getByRole("button", { name: "Add a Payment Schedule" }).click();
  const schedule = page.getByLabel("Payment schedule");
  await expect(schedule).toBeVisible();

  const recurring = page.getByText("Make Recurring", { exact: true });
  const time = page.getByLabel("Add the client's unbilled time");
  await recurring.click();
  await expect(schedule).toBeHidden();
  await expect(time).toBeChecked();
  await recurring.click();
  await expect(schedule).toBeVisible();
  // Without the hour, there is no reason to bill the client's time.
  await page.getByRole("button", { name: "Delete line 2" }).click();
  await recurring.click();
  await expect(time).not.toBeChecked();
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/api/resources/recurringProfiles") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Save Recurring Template" }).click();
  const template = (await (await saved).json()).data;
  expect(Number(template.amount)).toBe(50);
  expect((await saved).request().postDataJSON().unbilled).toBeNull();
});

test("an imported paused template: the editor shows Paused, saving Active resumes it, and the list filters and sorts by template status and dates (#1549)", async ({
  page,
}) => {
  const client = await createClient(page);
  const template = (name: string, nextDate: string) =>
    create(page, "recurringProfiles", {
      clientSourceId: client.sourceId,
      frequency: "m",
      nextDate,
      lines: [{ name, qty: 1, unitCost: 100 }],
    });
  const early = await template("Early retainer", "2099-01-01");
  await template("Late retainer", "2099-06-01");
  // As the FreshBooks import stores it.
  await api(page, "PUT", `/api/resources/recurringProfiles/${early.sourceId}`, {
    status: "paused",
  });
  const statusOf = async () =>
    (await api(page, "GET", `/api/resources/recurringProfiles/${early.sourceId}`)).data.status;

  await page.goto("/recurring-templates");
  await page.getByPlaceholder("Search templates").fill(client.organization);
  const rows = page.getByRole("table").locator("tbody tr");
  await expect(rows).toHaveCount(2);

  // Sorted by Last Issued / Next Issue Date: neither has issued, so by the next date.
  const sortByDates = page.getByRole("button", { name: "Last Issued" });
  await sortByDates.click();
  await expect(rows.first()).toContainText("Late retainer");
  await sortByDates.click();
  await expect(rows.first()).toContainText("Early retainer");

  // The status filter offers the template's statuses, not an invoice's.
  await page.getByTitle("Advanced Search").click();
  const statusFilter = page.locator(".adv-panel select").first();
  await expect(statusFilter.locator("option")).toHaveText([
    "All Statuses",
    "Active",
    "Paused",
    "Completed",
  ]);
  await statusFilter.selectOption("Paused");
  await page.locator(".adv-panel").getByRole("button", { name: "Apply" }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Early retainer");

  await rows.first().click();
  await expect(page).toHaveURL(new RegExp(`/recurring-templates/${early.sourceId}/edit`));
  const status = page.getByRole("combobox", { name: "Status", exact: true });
  await expect(status).toHaveValue("Paused");
  await status.selectOption("Active");
  await page.getByRole("button", { name: "Save Recurring Template" }).click();
  await expect.poll(statusOf).toBe("Active");
});
