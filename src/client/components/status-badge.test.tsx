import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { AGREEMENT_STATUS_LABELS } from "../../shared/agreements";
import { ONLINE_STATUSES } from "../../shared/online-payment-list";
import { BILL_STATUS_FILTERS } from "../lib/bill-search";
import { StatusBadge, statusColor } from "./ui";

describe("status colors", () => {
  it.each([
    ...Object.values(AGREEMENT_STATUS_LABELS),
    ...ONLINE_STATUSES.filter((s) => s !== "All"),
    ...BILL_STATUS_FILTERS,
    // Credits, time, projects, recurring templates, team members and banks.
    "Available",
    "Partially Applied",
    "Applied",
    "Partially Refunded",
    "Refunded",
    "Billed",
    "Partially Billed",
    "Unbilled",
    "Paused",
    "Stopped",
    "Invited",
    "Error",
    "Disconnected",
    "Manual",
  ])("%s has one", (status) => {
    expect(statusColor(status)).toBeDefined();
  });

  it("starts with a capital, however the record stores it", () => {
    expect(renderToStaticMarkup(<StatusBadge status="unpaid" />)).toBe(
      '<span class="badge amber">Unpaid</span>',
    );
  });
});
