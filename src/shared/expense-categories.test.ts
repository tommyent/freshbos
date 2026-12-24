import { describe, expect, it } from "vite-plus/test";
import {
  COGS_GROUP,
  expenseCategoryVisual,
  FRESHBOOKS_EXPENSE_CATEGORIES,
  groupExpenseCategories,
  OPERATING_EXPENSES_GROUP,
} from "./expense-categories";
import { UNCATEGORIZED_LABEL } from "./uncategorized";

describe("FRESHBOOKS_EXPENSE_CATEGORIES", () => {
  it("defines all 17 FreshBooks main categories with their subcategories, icons, and colors", () => {
    expect(FRESHBOOKS_EXPENSE_CATEGORIES).toHaveLength(17);
    const operating = FRESHBOOKS_EXPENSE_CATEGORIES.filter((c) => !c.isCogs);
    const cogs = FRESHBOOKS_EXPENSE_CATEGORIES.filter((c) => c.isCogs);
    expect(operating).toHaveLength(15);
    expect(cogs).toHaveLength(2);
    expect(cogs.map((c) => c.category)).toEqual(["Cost of Goods Sold", "Other Expenses"]);

    const totalSubcategories = FRESHBOOKS_EXPENSE_CATEGORIES.reduce(
      (sum, c) => sum + c.subcategories.length,
      0,
    );
    expect(totalSubcategories).toBe(43);

    // Spot check key main categories and subcategories from #1179.
    const car = operating.find((c) => c.category === "Car & Truck Expenses");
    expect(car).toMatchObject({ icon: "truck", color: "#C8558E" });
    expect(car?.subcategories).toEqual([
      "Gas",
      "Mileage",
      "Repairs",
      "Vehicle Insurance",
      "Vehicle Licensing",
    ]);

    const otherOp = operating.find((c) => c.category === "Other Expenses");
    expect(otherOp).toMatchObject({ icon: "shapes", color: "#F1A858" });
    expect(otherOp?.subcategories).toContain("Bank Fees");
    expect(otherOp?.subcategories).toContain("Wages");

    const office = operating.find((c) => c.category === "Office Expenses & Postage");
    expect(office).toMatchObject({ icon: "printer", color: "#3694DC" });
    expect(office?.subcategories).toEqual([
      "Hardware",
      "Office Supplies",
      "Packaging",
      "Postage",
      "Printing",
      "Shipping & Couriers",
      "Software",
      "Stationery",
    ]);
  });
});

describe("expenseCategoryVisual", () => {
  it("returns distinct icons/colors for Operating vs COGS Other Expenses", () => {
    expect(expenseCategoryVisual("Other Expenses", { isCogs: false })).toEqual({
      icon: "shapes",
      color: "#F1A858",
    });
    expect(expenseCategoryVisual("Other Expenses", { isCogs: true })).toEqual({
      icon: "receipt",
      color: "#000000",
      isCogsDarkNeutral: true,
    });
  });

  it("matches case-insensitively and handles '&' vs 'and' and Uncategorized variants", () => {
    expect(expenseCategoryVisual("Meals and Entertainment")).toEqual({
      icon: "utensils",
      color: "#4E7CD5",
    });
    expect(expenseCategoryVisual("Uncategorised")).toEqual({
      icon: "receipt",
      color: "#F7627C",
    });
    expect(expenseCategoryVisual("Cost of Goods Sold (COGS)")).toEqual({
      icon: "receipt",
      color: "#000000",
      isCogsDarkNeutral: true,
    });
  });

  it("supports legacy starter categories and falls back to Tag for custom names", () => {
    expect(expenseCategoryVisual("Advertising & Marketing")).toEqual({
      icon: "megaphone",
      color: "#F7627C",
    });
    expect(expenseCategoryVisual("My Custom Category")).toEqual({
      icon: "tag",
      color: "var(--text-muted)",
    });
  });
});

describe("groupExpenseCategories", () => {
  const sample = [
    { id: "1", name: "Travel", isCogs: false },
    { id: "2", name: "Airfare", parentSourceId: "1", isCogs: false },
    { id: "3", name: "Taxi & Parking", parentSourceId: "1", isCogs: false },
    { id: "4", name: "Advertising", isCogs: false },
    { id: "5", name: "Other Expenses", isCogs: false },
    { id: "6", name: "Bank Fees", parentSourceId: "5", isCogs: false },
    { id: "7", name: "Cost of Goods Sold", isCogs: true },
    { id: "8", name: "Cost of Billed Expenses", parentSourceId: "7", isCogs: true },
    { id: "9", name: "Other Expenses", isCogs: true },
    { id: "10", name: "Uncategorized Expenses", isCogs: false },
    { id: "11", name: "Hidden Cat", isCogs: false, visibilityState: 2 },
    { id: "12", name: "Deleted Cat", isCogs: false, visibilityState: 1 },
  ];

  it("groups Operating Expenses and Cost of Goods Sold with subcategories under their parents", () => {
    const { sections } = groupExpenseCategories(sample);
    expect(sections.map((s) => s.label)).toEqual([OPERATING_EXPENSES_GROUP, COGS_GROUP]);

    expect(
      sections[0].items.map((i) => ({
        label: i.label,
        sub: i.isSubcategory,
        parent: i.parentName,
        value: i.value,
      })),
    ).toEqual([
      { label: "Advertising", sub: false, parent: undefined, value: "4" },
      { label: "Other Expenses", sub: false, parent: undefined, value: "5" },
      { label: "Bank Fees", sub: true, parent: "Other Expenses", value: "6" },
      { label: "Travel", sub: false, parent: undefined, value: "1" },
      { label: "Airfare", sub: true, parent: "Travel", value: "2" },
      { label: "Taxi & Parking", sub: true, parent: "Travel", value: "3" },
      { label: UNCATEGORIZED_LABEL, sub: false, parent: undefined, value: "" },
    ]);

    expect(
      sections[1].items.map((i) => ({
        label: i.label,
        sub: i.isSubcategory,
        parent: i.parentName,
        value: i.value,
      })),
    ).toEqual([
      { label: "Cost of Goods Sold", sub: false, parent: undefined, value: "7" },
      { label: "Cost of Billed Expenses", sub: true, parent: "Cost of Goods Sold", value: "8" },
      { label: "Other Expenses", sub: false, parent: undefined, value: "9" },
    ]);
  });

  it("keeps a hidden category when it is the currently selected value, without showing others", () => {
    const withoutSel = groupExpenseCategories(sample);
    expect(withoutSel.flat.some((o) => o.label === "Hidden Cat")).toBe(false);

    const withSel = groupExpenseCategories(sample, { selectedValue: "11" });
    const hidden = withSel.flat.find((o) => o.value === "11");
    expect(hidden).toMatchObject({ label: "Hidden Cat", isHidden: true, isSubcategory: false });
  });

  it("keeps parent context when searching for a subcategory, and shows children when searching a parent", () => {
    const byChild = groupExpenseCategories(sample, { query: "airfare" });
    expect(byChild.sections).toHaveLength(1);
    expect(byChild.sections[0].items.map((i) => [i.label, i.isSubcategory])).toEqual([
      ["Travel", false],
      ["Airfare", true],
    ]);

    const byParent = groupExpenseCategories(sample, { query: "travel" });
    expect(byParent.sections[0].items.map((i) => [i.label, i.isSubcategory])).toEqual([
      ["Travel", false],
      ["Airfare", true],
      ["Taxi & Parking", true],
    ]);
  });

  it("folds multiple Uncategorized variants into one option and keeps selected uncategorized id", () => {
    const dupUncat = [...sample, { id: "13", name: "Uncategorized", isCogs: false }];
    const res = groupExpenseCategories(dupUncat, { selectedValue: "13" });
    const uncatOptions = res.flat.filter((o) => o.isUncategorized);
    expect(uncatOptions).toHaveLength(1);
    expect(uncatOptions[0].value).toBe("13");
    expect(uncatOptions[0].label).toBe(UNCATEGORIZED_LABEL);
  });

  it("promotes an active subcategory whose parent is hidden so it remains selectable", () => {
    const rows = [
      { id: "p", name: "Hidden Parent", isCogs: false, visibilityState: 2 },
      { id: "c", name: "Active Child", parentSourceId: "p", isCogs: false, visibilityState: 0 },
    ];
    const res = groupExpenseCategories(rows, { uncategorizedMode: "none" });
    expect(res.flat.map((o) => ({ label: o.label, sub: o.isSubcategory }))).toEqual([
      { label: "Active Child", sub: false },
    ]);
  });
});
