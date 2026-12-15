import {
  type CategoryMappingEntry,
  ErrorCode,
  ExitCode,
  FatalError
} from "../../../contracts/index.js";
import { sanitizeUntrustedField } from "../../../domain/index.js";

export const DEFAULT_CATEGORIES: readonly CategoryMappingEntry[] = [
  {
    key: 0,
    name: "开屏广告",
    keywords: ["开屏", "启动页", "splash", "launch", "跳过广告", "skip"]
  },
  {
    key: 1,
    name: "弹窗广告",
    keywords: [
      "弹窗",
      "浮窗",
      "悬浮",
      "插屏",
      "广告弹窗",
      "popup",
      "dialog",
      "close_ad",
      "关闭广告"
    ]
  },
  {
    key: 2,
    name: "更新提示",
    keywords: ["更新", "升级", "新版", "update", "upgrade", "new version"]
  },
  {
    key: 3,
    name: "青少年模式",
    keywords: ["青少年", "未成年", "儿童模式", "teen", "youth", "minor"]
  },
  {
    key: 4,
    name: "通知提示",
    keywords: ["通知", "开启推送", "消息提醒", "notification", "push"]
  },
  {
    key: 5,
    name: "功能类",
    keywords: ["自动", "原图", "签到", "赞", "展开", "切换", "功能", "auto", "full_image"]
  },
  {
    key: 99,
    name: "其他",
    keywords: []
  }
];

export interface CategoryTable {
  readonly ordered: readonly CategoryMappingEntry[];
  readonly byKey: ReadonlyMap<number, CategoryMappingEntry>;
}

export function buildCategoryTable(
  customMappings?: readonly CategoryMappingEntry[]
): CategoryTable {
  const customSeenKeys = new Set<number>();
  for (const cm of customMappings ?? []) {
    if (customSeenKeys.has(cm.key)) {
      throw new FatalError(
        ErrorCode.ERR_INVALID_CATEGORY_MAPPING,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Duplicate custom category key: ${cm.key}`
      );
    }
    customSeenKeys.add(cm.key);
  }

  const byKey = new Map<number, CategoryMappingEntry>();
  for (const def of DEFAULT_CATEGORIES) {
    byKey.set(def.key, {
      key: def.key,
      name: def.name,
      keywords: [...def.keywords]
    });
  }
  for (const cm of customMappings ?? []) {
    byKey.set(cm.key, {
      key: cm.key,
      name: cm.name.trim(),
      keywords: [...cm.keywords]
    });
  }

  // Order: non-99 entries in insertion/key order, with 99 fallback last
  const ordered = [...byKey.values()].sort((a, b) => {
    if (a.key === 99 && b.key !== 99) return 1;
    if (b.key === 99 && a.key !== 99) return -1;
    return a.key - b.key;
  });

  const seenNames: string[] = [];
  for (const cat of ordered) {
    if (cat.name.length === 0) {
      throw new FatalError(
        ErrorCode.ERR_INVALID_CATEGORY_MAPPING,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Category key ${cat.key} has empty name`
      );
    }
    if (seenNames.includes(cat.name)) {
      throw new FatalError(
        ErrorCode.ERR_INVALID_CATEGORY_MAPPING,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Duplicate category name '${cat.name}'`
      );
    }
    for (const existing of seenNames) {
      if (existing.startsWith(cat.name) || cat.name.startsWith(existing)) {
        throw new FatalError(
          ErrorCode.ERR_INVALID_CATEGORY_MAPPING,
          ExitCode.INVALID_INPUT_OR_CONTRACT,
          `Category names '${existing}' and '${cat.name}' must not be prefixes of each other`
        );
      }
    }
    seenNames.push(cat.name);
  }

  return { ordered, byKey };
}

export function classifyGroupCategory(params: {
  readonly table: CategoryTable;
  readonly groupName: string;
  readonly ruleNames: readonly string[];
  readonly explicitCategoryKey?: number;
}): CategoryMappingEntry {
  const { table, groupName, ruleNames, explicitCategoryKey } = params;

  if (explicitCategoryKey !== undefined) {
    const found = table.byKey.get(explicitCategoryKey);
    if (!found) {
      throw new FatalError(
        ErrorCode.ERR_INVALID_CATEGORY_MAPPING,
        ExitCode.INVALID_INPUT_OR_CONTRACT,
        `Unknown explicit categoryKey=${explicitCategoryKey}`
      );
    }
    return found;
  }

  const trimmedName = groupName.trim();
  for (const cat of table.ordered) {
    if (trimmedName.startsWith(cat.name)) {
      return cat;
    }
  }

  const haystack = `${trimmedName} ${ruleNames.join(" ")}`.toLowerCase();
  for (const cat of table.ordered) {
    if (cat.key === 99) continue;
    for (const kw of cat.keywords) {
      if (haystack.includes(kw.toLowerCase())) {
        return cat;
      }
    }
  }

  return (
    table.byKey.get(99) ??
    table.ordered[table.ordered.length - 1] ?? {
      key: 99,
      name: "其他",
      keywords: []
    }
  );
}

export function formatCategoryGroupName(params: {
  readonly categoryName: string;
  readonly rawGroupName: string;
  readonly origin: "custom" | "upstream";
  readonly sourceId: string;
  readonly isDisabled: boolean;
}): string {
  const { categoryName, rawGroupName, origin, sourceId, isDisabled } = params;
  const cleanGroup: string = sanitizeUntrustedField(rawGroupName, 256);

  let body: string = cleanGroup;
  if (body.startsWith(categoryName)) {
    body = body
      .slice(categoryName.length)
      .replace(/^[\s\-:：]+/, "")
      .trim();
  }
  if (body.length === 0) {
    body = "规则";
  }

  const shortTag =
    origin === "custom"
      ? "custom"
      : sanitizeUntrustedField(sourceId.startsWith("gh:") ? sourceId.slice(3) : sourceId, 24) ||
        "upstream";

  const head = `${categoryName}-`;
  const tail = ` [${shortTag}]${isDisabled ? " [已禁用]" : ""}`;

  const headCp = Array.from(head);
  const bodyCp = Array.from(body);
  const tailCp = Array.from(tail);
  const maxTotal = 80;

  if (headCp.length + bodyCp.length + tailCp.length <= maxTotal) {
    return `${head}${body}${tail}`;
  }

  const bodyBudget = maxTotal - headCp.length - tailCp.length;
  if (bodyBudget >= 2) {
    const truncatedBody = `${bodyCp.slice(0, bodyBudget - 1).join("")}…`;
    return `${head}${truncatedBody}${tail}`;
  }
  if (bodyBudget === 1) {
    return `${head}…${tail}`;
  }

  // Fallback if categoryName + tail alone exceeds 80: keep full categoryName and tail intact
  return `${categoryName}${tail}`;
}
