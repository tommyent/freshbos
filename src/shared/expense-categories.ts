/**
 * FreshBooks' starter expense categories, their icons and colors, and the grouping logic that
 * turns flat category rows into the two-group (Operating Expenses / Cost of Goods Sold) menu
 * with subcategories indented underneath their main category (#1179).
 *
 * Pure data and functions — shared by the server (seeding, import folding), and the client
 * (pickers, icons, Manage Categories).
 */
import { foldUncategorized, isUncategorizedName, UNCATEGORIZED_LABEL } from "./uncategorized";

export type ExpenseCategoryIconKey =
  | "megaphone"
  | "truck"
  | "users"
  | "apple"
  | "stethoscope"
  | "utensils"
  | "printer"
  | "shapes"
  | "smile"
  | "briefcase"
  | "home"
  | "wrench"
  | "plane"
  | "phone"
  | "receipt"
  | "tag";

export interface StarterMainCategory {
  readonly category: string;
  readonly isCogs: boolean;
  readonly icon: ExpenseCategoryIconKey;
  readonly color: string;
  readonly subcategories: readonly string[];
}

/**
 * FreshBooks' 17 main categories and their subcategories (Operating Expenses first, then Cost of
 * Goods Sold). New businesses start with this set; existing businesses keep what they have.
 */
export const FRESHBOOKS_EXPENSE_CATEGORIES: readonly StarterMainCategory[] = [
  {
    category: "Advertising",
    isCogs: false,
    icon: "megaphone",
    color: "#F7627C",
    subcategories: [],
  },
  {
    category: "Car & Truck Expenses",
    isCogs: false,
    icon: "truck",
    color: "#C8558E",
    subcategories: ["Gas", "Mileage", "Repairs", "Vehicle Insurance", "Vehicle Licensing"],
  },
  {
    category: "Contractors",
    isCogs: false,
    icon: "users",
    color: "#9C4AA4",
    subcategories: [],
  },
  {
    category: "Education and Training",
    isCogs: false,
    icon: "apple",
    color: "#7D4DC7",
    subcategories: [],
  },
  {
    category: "Employee Benefits",
    isCogs: false,
    icon: "stethoscope",
    color: "#6665CE",
    subcategories: ["Accident Insurance", "Health Insurance", "Life Insurance"],
  },
  {
    category: "Meals & Entertainment",
    isCogs: false,
    icon: "utensils",
    color: "#4E7CD5",
    subcategories: ["Entertainment", "Restaurants/Dining"],
  },
  {
    category: "Office Expenses & Postage",
    isCogs: false,
    icon: "printer",
    color: "#3694DC",
    subcategories: [
      "Hardware",
      "Office Supplies",
      "Packaging",
      "Postage",
      "Printing",
      "Shipping & Couriers",
      "Software",
      "Stationery",
    ],
  },
  {
    category: "Other Expenses",
    isCogs: false,
    icon: "shapes",
    color: "#F1A858",
    subcategories: [
      "Bank Fees",
      "Business Insurance",
      "Commissions",
      "Depreciation",
      "Interest - Mortgage",
      "Interest - Other",
      "Online Services",
      "Reference Materials",
      "Repairs & Maintenance",
      "Subscriptions/Dues/Memberships",
      "Taxes & Licenses",
      "Wages",
    ],
  },
  {
    category: "Personal",
    isCogs: false,
    icon: "smile",
    color: "#4A9A9D",
    subcategories: [],
  },
  {
    category: "Professional Services",
    isCogs: false,
    icon: "briefcase",
    color: "#6EAF6F",
    subcategories: ["Accounting", "Legal Fees"],
  },
  {
    category: "Rent or Lease",
    isCogs: false,
    icon: "home",
    color: "#93C641",
    subcategories: ["Equipment", "Machinery", "Office Space", "Vehicles"],
  },
  {
    category: "Supplies",
    isCogs: false,
    icon: "wrench",
    color: "#AFC540",
    subcategories: [],
  },
  {
    category: "Travel",
    isCogs: false,
    icon: "plane",
    color: "#CBC540",
    subcategories: ["Airfare", "Hotel/Lodging/Accommodation", "Taxi & Parking"],
  },
  {
    category: "Uncategorized Expenses",
    isCogs: false,
    icon: "receipt",
    color: "#F7627C",
    subcategories: [],
  },
  {
    category: "Utilities",
    isCogs: false,
    icon: "phone",
    color: "#EECB46",
    subcategories: ["Gas & Electrical", "Phone"],
  },
  {
    category: "Cost of Goods Sold",
    isCogs: true,
    icon: "receipt",
    color: "#000000",
    subcategories: ["Cost of Billed Expenses", "Cost of Shipping & Handling"],
  },
  {
    category: "Other Expenses",
    isCogs: true,
    icon: "receipt",
    color: "#000000",
    subcategories: [],
  },
];

/** The 13 starter categories earlier versions of BosBooks seeded (kept for import folding). */
export const LEGACY_STARTER_CATEGORY_NAMES: readonly string[] = [
  "Advertising & Marketing",
  "Bank Fees",
  "Cost of Goods Sold",
  "Equipment",
  "Insurance",
  "Meals & Entertainment",
  "Office Supplies",
  "Professional Services",
  "Rent",
  "Software & Subscriptions",
  "Telephone & Internet",
  "Travel",
  "Utilities",
];

/** Every starter category name (legacy + FreshBooks main and subcategories) for import folding. */
export const ALL_STARTER_CATEGORY_NAMES: readonly string[] = [
  ...LEGACY_STARTER_CATEGORY_NAMES,
  ...FRESHBOOKS_EXPENSE_CATEGORIES.flatMap((m) => [m.category, ...m.subcategories]),
];

/** Normalizes a category name for matching ("Meals & Entertainment" === "meals and entertainment"). */
export function normalizeExpenseCategoryKey(name: string): string {
  return name
    .toLowerCase()
    .replaceAll(/\s*\(cogs\)\s*$/g, "")
    .replaceAll("&", " and ")
    .replaceAll(/[^a-z0-9]+/g, " ")
    .trim();
}

export interface ExpenseCategoryVisual {
  icon: ExpenseCategoryIconKey;
  /** Hex color, or "cogs" when the black FreshBooks COGS icon should adapt to dark mode. */
  color: string;
  /** True for COGS icons (#000000 in light mode, light text in dark mode via --cat-cogs-icon). */
  isCogsDarkNeutral?: boolean;
}

const OPERATING_VISUALS = new Map<string, ExpenseCategoryVisual>();
const COGS_VISUALS = new Map<string, ExpenseCategoryVisual>();
const SUBCATEGORY_VISUALS = new Map<string, ExpenseCategoryVisual>();

for (const item of FRESHBOOKS_EXPENSE_CATEGORIES) {
  const key = normalizeExpenseCategoryKey(item.category);
  const visual: ExpenseCategoryVisual = {
    icon: item.icon,
    color: item.color,
    ...(item.color === "#000000" ? { isCogsDarkNeutral: true } : {}),
  };
  if (item.isCogs) COGS_VISUALS.set(key, visual);
  else OPERATING_VISUALS.set(key, visual);
  for (const sub of item.subcategories) {
    const subKey = normalizeExpenseCategoryKey(sub);
    if (!SUBCATEGORY_VISUALS.has(subKey)) SUBCATEGORY_VISUALS.set(subKey, visual);
  }
}

/** Visuals for legacy BosBooks starter categories so existing businesses keep crisp colored icons. */
const LEGACY_VISUALS = new Map<string, ExpenseCategoryVisual>([
  [normalizeExpenseCategoryKey("Advertising & Marketing"), { icon: "megaphone", color: "#F7627C" }],
  [normalizeExpenseCategoryKey("Rent"), { icon: "home", color: "#93C641" }],
  [normalizeExpenseCategoryKey("Insurance"), { icon: "stethoscope", color: "#6665CE" }],
  [normalizeExpenseCategoryKey("Telephone & Internet"), { icon: "phone", color: "#EECB46" }],
  [normalizeExpenseCategoryKey("Software & Subscriptions"), { icon: "printer", color: "#3694DC" }],
  [normalizeExpenseCategoryKey("Bank & Payment Fees"), { icon: "shapes", color: "#F1A858" }],
]);

const DEFAULT_COGS_VISUAL: ExpenseCategoryVisual = {
  icon: "receipt",
  color: "#000000",
  isCogsDarkNeutral: true,
};

const DEFAULT_FALLBACK_VISUAL: ExpenseCategoryVisual = {
  icon: "tag",
  color: "var(--text-muted)",
};

/**
 * Resolves the icon and color for an expense category.
 * Main categories match FreshBooks' exact palette; COGS categories use the black Receipt icon
 * (which adapts to light text in dark mode); custom categories fall back to a neutral Tag.
 */
export function expenseCategoryVisual(
  categoryName: string | null | undefined,
  opts?: { isCogs?: boolean; parentCategory?: string | null },
): ExpenseCategoryVisual {
  const name = (categoryName ?? "").trim();
  if (!name || isUncategorizedName(name)) {
    return { icon: "receipt", color: "#F7627C" };
  }
  const key = normalizeExpenseCategoryKey(name);
  if (opts?.isCogs) {
    const exact = COGS_VISUALS.get(key);
    if (exact) return exact;
    return DEFAULT_COGS_VISUAL;
  }
  const operating = OPERATING_VISUALS.get(key);
  if (operating) return operating;
  if (key === "cost of goods sold") return DEFAULT_COGS_VISUAL;
  const legacy = LEGACY_VISUALS.get(key);
  if (legacy) return legacy;
  if (opts?.parentCategory) {
    const parentVisual = expenseCategoryVisual(opts.parentCategory, { isCogs: opts.isCogs });
    if (parentVisual.icon !== "tag") return parentVisual;
  }
  const fromSub = SUBCATEGORY_VISUALS.get(key);
  if (fromSub) return fromSub;
  return DEFAULT_FALLBACK_VISUAL;
}

/** The CSS color of an expense category's icon, for the icon and anything drawn to match it. */
export function expenseCategoryColor(
  categoryName: string | null | undefined,
  opts?: { isCogs?: boolean; parentCategory?: string | null },
): string {
  const visual = expenseCategoryVisual(categoryName, opts);
  return visual.isCogsDarkNeutral ? "var(--cat-cogs-icon)" : visual.color;
}

// ---------------------------------------------------------------------------
// Grouped category menu builder (Operating Expenses / Cost of Goods Sold)
// ---------------------------------------------------------------------------

export const OPERATING_EXPENSES_GROUP = "Operating Expenses";
export const COGS_GROUP = "Cost of Goods Sold";

export type CategoryGroupLabel = typeof OPERATING_EXPENSES_GROUP | typeof COGS_GROUP;

/** Minimal normalized category shape accepted by the grouped category menu builder. */
export interface ExpenseCategoryItem {
  id: string;
  name: string;
  parentSourceId?: string | null;
  isCogs?: boolean;
  visibilityState?: number | null;
}

export interface GroupedCategoryOption {
  /** Value submitted/stored when picked (usually sourceId, or "" for blank Uncategorized). */
  value: string;
  /** Unique React key (distinguishes items even if value === ""). */
  key: string;
  /** Display label. */
  label: string;
  /** Which top-level section this option sits under. */
  group: CategoryGroupLabel;
  /** True for subcategories (indented underneath their parent, no icon). */
  isSubcategory: boolean;
  /** Parent category name when this option is a subcategory. */
  parentName?: string;
  /** Parent category id when this option is a subcategory. */
  parentId?: string;
  /** True for COGS items. */
  isCogs: boolean;
  /** True when this option is only shown because the edited record already uses a hidden category. */
  isHidden?: boolean;
  /** True for the single folded Uncategorized Expenses choice (#430). */
  isUncategorized?: boolean;
  /** True when the underlying category is a real DB row (stores its sourceId). */
  sourceId?: string;
}

export interface CategoryGroupSection {
  label: CategoryGroupLabel;
  items: GroupedCategoryOption[];
}

export type UncategorizedMode =
  /** Show one "Uncategorized Expenses" choice whose value is "" (or the selected uncategorized id). */
  | "blank"
  /** Show one "Uncategorized Expenses" choice whose value is the canonical category id (omitted if none). */
  | "canonical"
  /** Like canonical, falling back to "" if the selected category is uncategorized. */
  | "canonicalOrBlank"
  /** Show one "Uncategorized Expenses" choice whose value is UNCATEGORIZED_LABEL (for URL filters). */
  | "label"
  /** Do not include Uncategorized Expenses (e.g. Mileage "Automatic" or AI review). */
  | "none";

export interface GroupCategoriesOptions {
  /** Currently chosen value; keeps an existing hidden category in the menu so editing preserves it. */
  selectedValue?: string | null;
  /** How Uncategorized Expenses is represented in the menu (#430). Defaults to "blank". */
  uncategorizedMode?: UncategorizedMode;
  /** Optional search string; matches main categories and subcategories while keeping hierarchy. */
  query?: string;
  /** Include hidden categories (visibilityState === 2) as normal items (for Manage Categories). */
  includeAllHidden?: boolean;
}

const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/**
 * Organizes flat expense category rows into FreshBooks' two top-level groups ("Operating Expenses"
 * and "Cost of Goods Sold"), with each main category listed alphabetically and its subcategories
 * sorted alphabetically underneath.
 *
 * - Deleted rows (visibilityState === 1) are always excluded.
 * - Hidden rows (visibilityState === 2) are excluded unless `includeAllHidden` is true OR the row
 *   is currently selected (`selectedValue`), preserving an existing expense's hidden category.
 * - Uncategorized variants are folded into a single "Uncategorized Expenses" choice (#430).
 * - When `query` is non-empty, matching a main category keeps it and its children; matching a
 *   subcategory keeps its parent main category above it for context plus the matching children.
 */
export function groupExpenseCategories(
  rawCategories: readonly ExpenseCategoryItem[],
  opts: GroupCategoriesOptions = {},
): {
  sections: CategoryGroupSection[];
  flat: GroupedCategoryOption[];
  uncategorizedValue: string | null;
} {
  const mode = opts.uncategorizedMode ?? "blank";
  const selected = (opts.selectedValue ?? "").trim();
  const q = (opts.query ?? "").trim().toLowerCase();

  // Deduplicate by id and exclude deleted rows.
  const byId = new Map<string, ExpenseCategoryItem>();
  for (const c of rawCategories) {
    const id = String(c.id ?? "").trim();
    const name = String(c.name ?? "").trim();
    if (!id || !name) continue;
    if (Number(c.visibilityState ?? 0) === 1) continue;
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        name,
        parentSourceId: c.parentSourceId ? String(c.parentSourceId) : null,
        isCogs: Boolean(c.isCogs),
        visibilityState: c.visibilityState ?? 0,
      });
    }
  }

  // Keep active categories, plus the currently selected category even if hidden (visibilityState 2).
  const visible = Array.from(byId.values()).filter((c) => {
    const isHidden = Number(c.visibilityState ?? 0) === 2;
    if (!isHidden) return true;
    if (opts.includeAllHidden) return true;
    return Boolean(selected) && (c.id === selected || c.name === selected);
  });

  // Fold every Uncategorized variant (#430).
  const folded = foldUncategorized(
    visible,
    (c) => c.name,
    (c) => c.id,
    selected,
  );
  const foldedUncatIds = new Set(
    visible.filter((c) => isUncategorizedName(c.name)).map((c) => c.id),
  );

  let uncategorizedValue: string | null = null;
  if (mode === "blank") {
    uncategorizedValue = folded.uncategorizedValue;
  } else if (mode === "canonical") {
    uncategorizedValue = folded.canonicalId;
  } else if (mode === "canonicalOrBlank") {
    uncategorizedValue = folded.uncategorizedValue || folded.canonicalId;
  } else if (mode === "label") {
    uncategorizedValue = UNCATEGORIZED_LABEL;
  }

  const nonUncat = folded.items;
  const visibleIds = new Set(nonUncat.map((c) => c.id));

  // Separate top-level main categories from subcategories whose parent is visible.
  type MainNode = {
    key: string;
    value: string;
    name: string;
    isCogs: boolean;
    isHidden: boolean;
    isUncategorized: boolean;
    sourceId?: string;
    children: ExpenseCategoryItem[];
  };

  const mainById = new Map<string, MainNode>();
  const uncatNode: MainNode | null =
    uncategorizedValue !== null
      ? {
          key: `uncategorized:${uncategorizedValue}`,
          value: uncategorizedValue,
          name: UNCATEGORIZED_LABEL,
          isCogs: false,
          isHidden: false,
          isUncategorized: true,
          sourceId: folded.canonicalId ?? undefined,
          children: [],
        }
      : null;

  for (const c of nonUncat) {
    const parentId = c.parentSourceId;
    const hasVisibleParent =
      Boolean(parentId) &&
      (visibleIds.has(parentId!) || (uncatNode !== null && foldedUncatIds.has(parentId!)));
    if (!hasVisibleParent) {
      mainById.set(c.id, {
        key: `cat:${c.id}`,
        value: c.id,
        name: c.name,
        isCogs: Boolean(c.isCogs),
        isHidden: Number(c.visibilityState ?? 0) === 2,
        isUncategorized: false,
        sourceId: c.id,
        children: [],
      });
    }
  }

  for (const c of nonUncat) {
    const parentId = c.parentSourceId;
    if (!parentId) continue;
    const parentNode = mainById.get(parentId);
    if (parentNode) {
      parentNode.children.push(c);
    } else if (uncatNode && foldedUncatIds.has(parentId)) {
      uncatNode.children.push(c);
    }
  }

  const operatingMains: MainNode[] = [];
  const cogsMains: MainNode[] = [];
  for (const node of mainById.values()) {
    node.children.sort(byName);
    if (node.isCogs) cogsMains.push(node);
    else operatingMains.push(node);
  }
  if (uncatNode) {
    uncatNode.children.sort(byName);
    operatingMains.push(uncatNode);
  }
  operatingMains.sort(byName);
  cogsMains.sort(byName);

  const buildSection = (
    label: CategoryGroupLabel,
    mains: MainNode[],
  ): CategoryGroupSection | null => {
    const items: GroupedCategoryOption[] = [];
    for (const main of mains) {
      const mainMatches = !q || main.name.toLowerCase().includes(q);
      const matchingChildren = mainMatches
        ? main.children
        : main.children.filter((ch) => ch.name.toLowerCase().includes(q));
      if (!mainMatches && matchingChildren.length === 0) continue;

      items.push({
        key: main.key,
        value: main.value,
        label: main.name,
        group: label,
        isSubcategory: false,
        isCogs: main.isCogs,
        isHidden: main.isHidden,
        isUncategorized: main.isUncategorized,
        sourceId: main.sourceId,
      });

      for (const ch of matchingChildren) {
        items.push({
          key: `cat:${ch.id}`,
          value: ch.id,
          label: ch.name,
          group: label,
          isSubcategory: true,
          parentName: main.name,
          parentId: main.sourceId,
          isCogs: main.isCogs,
          isHidden: Number(ch.visibilityState ?? 0) === 2,
          sourceId: ch.id,
        });
      }
    }
    return items.length > 0 ? { label, items } : null;
  };

  const sections: CategoryGroupSection[] = [];
  const opSection = buildSection(OPERATING_EXPENSES_GROUP, operatingMains);
  if (opSection) sections.push(opSection);
  const cogsSection = buildSection(COGS_GROUP, cogsMains);
  if (cogsSection) sections.push(cogsSection);

  return {
    sections,
    flat: sections.flatMap((s) => s.items),
    uncategorizedValue,
  };
}
