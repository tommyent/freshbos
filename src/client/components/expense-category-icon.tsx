/**
 * Colored Lucide icon for an expense category, using FreshBooks' 17-category icon and color set
 * (#1179). Decorative (aria-hidden="true") because every category always renders visible text.
 */
import type { ComponentType } from "react";
import {
  Apple,
  Briefcase,
  Home,
  Megaphone,
  Phone,
  Plane,
  Printer,
  Receipt,
  Shapes,
  Smile,
  Stethoscope,
  Tag,
  Truck,
  Users,
  Utensils,
  Wrench,
} from "lucide-react";
import { expenseCategoryColor, expenseCategoryVisual } from "../../shared/expense-categories";
import type { ExpenseCategoryIconKey } from "../../shared/expense-categories";

type IconComponent = ComponentType<{
  size?: number;
  strokeWidth?: number;
  "aria-hidden"?: boolean;
  style?: React.CSSProperties;
  className?: string;
}>;

const ICONS: Record<ExpenseCategoryIconKey, IconComponent> = {
  megaphone: Megaphone,
  truck: Truck,
  users: Users,
  apple: Apple,
  stethoscope: Stethoscope,
  utensils: Utensils,
  printer: Printer,
  shapes: Shapes,
  smile: Smile,
  briefcase: Briefcase,
  home: Home,
  wrench: Wrench,
  plane: Plane,
  phone: Phone,
  receipt: Receipt,
  tag: Tag,
};

export function ExpenseCategoryIcon({
  category,
  isCogs,
  parentCategory,
  size = 15,
}: {
  category: string;
  isCogs?: boolean;
  parentCategory?: string | null;
  size?: number;
}) {
  const visual = expenseCategoryVisual(category, { isCogs, parentCategory });
  const Icon = ICONS[visual.icon] ?? Tag;
  const color = expenseCategoryColor(category, { isCogs, parentCategory });
  return (
    <Icon
      size={size}
      strokeWidth={2}
      aria-hidden={true}
      className="cat-opt-icon"
      style={{ color, flex: "none" }}
    />
  );
}
