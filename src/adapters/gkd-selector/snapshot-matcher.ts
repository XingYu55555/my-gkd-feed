import { JsNodeAdapter, MatchOptions, Selector, SelectorCompileResult } from "@gkd-kit/selector";
import type {
  SnapshotDocument,
  SnapshotMatchOutcome,
  SnapshotNode
} from "../../contracts/index.js";

class StepLimitExceededError extends Error {
  constructor(limit: number) {
    super(`Selector matching exceeded maxSteps (${limit})`);
    this.name = "StepLimitExceededError";
  }
}

class SnapshotJsNodeAdapter extends JsNodeAdapter<SnapshotNode> {
  private steps = 0;

  constructor(
    private readonly parentMap: WeakMap<SnapshotNode, SnapshotNode>,
    private readonly maxSteps: number
  ) {
    super();
  }

  private tick(): void {
    this.steps += 1;
    if (this.steps > this.maxSteps) {
      throw new StepLimitExceededError(this.maxSteps);
    }
  }

  override getAttr(target: unknown, name: string): unknown {
    this.tick();
    if (target && typeof target === "object") {
      const rec = target as Record<string, unknown>;
      if (name === "childCount" && rec.childCount === undefined) {
        return Array.isArray(rec.children) ? rec.children.length : 0;
      }
      return rec[name];
    }
    return undefined;
  }

  override getName(node: SnapshotNode): string | null {
    this.tick();
    return typeof node.name === "string" ? node.name : null;
  }

  override getChildCount(node: SnapshotNode): number {
    this.tick();
    if (Array.isArray(node.children)) return node.children.length;
    return typeof node.childCount === "number" ? node.childCount : 0;
  }

  override getChild(node: SnapshotNode, index: number): SnapshotNode | null {
    this.tick();
    if (!Array.isArray(node.children)) return null;
    return node.children[index] ?? null;
  }

  override getParent(node: SnapshotNode): SnapshotNode | null {
    this.tick();
    return this.parentMap.get(node) ?? null;
  }

  override getNodeKey(node: SnapshotNode): NonNullable<unknown> {
    return node;
  }
}

function indexParents(
  nodes: readonly SnapshotNode[],
  parent: SnapshotNode | undefined,
  parentMap: WeakMap<SnapshotNode, SnapshotNode>
): void {
  for (const node of nodes) {
    if (parent !== undefined) {
      parentMap.set(node, parent);
    }
    if (Array.isArray(node.children) && node.children.length > 0) {
      indexParents(node.children, node, parentMap);
    }
  }
}

function collectNodeTextAndDesc(node: SnapshotNode, out: string[]): void {
  if (typeof node.text === "string" && node.text.length > 0) {
    out.push(node.text);
  }
  if (typeof node.desc === "string" && node.desc.length > 0) {
    out.push(node.desc);
  }
}

function collectNeighborTexts(
  target: SnapshotNode,
  parentMap: WeakMap<SnapshotNode, SnapshotNode>
): string[] {
  const texts: string[] = [];
  collectNodeTextAndDesc(target, texts);

  const parent = parentMap.get(target);
  if (parent) {
    collectNodeTextAndDesc(parent, texts);
    if (Array.isArray(parent.children)) {
      for (const sibling of parent.children) {
        if (sibling !== target) {
          collectNodeTextAndDesc(sibling, texts);
        }
      }
    }
  }

  // Also include up to 16 descendants of target
  const queue: SnapshotNode[] = Array.isArray(target.children) ? [...target.children] : [];
  let visited = 0;
  while (queue.length > 0 && visited < 16) {
    const cur = queue.shift();
    if (!cur) break;
    visited += 1;
    collectNodeTextAndDesc(cur, texts);
    if (Array.isArray(cur.children)) {
      for (const c of cur.children) queue.push(c);
    }
  }

  return [...new Set(texts)];
}

export function matchSnapshotWithSelector(input: {
  selectors: readonly string[];
  anySelectors?: readonly string[];
  snapshot: SnapshotDocument;
  maxSteps: number;
}): SnapshotMatchOutcome {
  if (input.snapshot.nodes.length === 0) {
    return { status: "NO_MATCH" };
  }
  if (input.selectors.length === 0 && (!input.anySelectors || input.anySelectors.length === 0)) {
    return { status: "NO_MATCH" };
  }

  const compiledRequired: Selector[] = [];
  for (const selStr of input.selectors) {
    const res = Selector.compile(selStr);
    if (res instanceof SelectorCompileResult.Failure) {
      return { status: "ERROR", message: `Selector compile error: ${res.error.message}` };
    }
    compiledRequired.push(res.value);
  }

  const compiledAny: Selector[] = [];
  for (const selStr of input.anySelectors ?? []) {
    const res = Selector.compile(selStr);
    if (res instanceof SelectorCompileResult.Failure) {
      return { status: "ERROR", message: `Selector compile error: ${res.error.message}` };
    }
    compiledAny.push(res.value);
  }

  const parentMap = new WeakMap<SnapshotNode, SnapshotNode>();
  const rootNode: SnapshotNode =
    input.snapshot.nodes.length === 1 && input.snapshot.nodes[0]
      ? input.snapshot.nodes[0]
      : { name: "Root", children: input.snapshot.nodes, childCount: input.snapshot.nodes.length };

  if (input.snapshot.nodes.length === 1) {
    indexParents(input.snapshot.nodes, undefined, parentMap);
  } else {
    indexParents(input.snapshot.nodes, rootNode, parentMap);
  }

  const adapter = new SnapshotJsNodeAdapter(parentMap, input.maxSteps);
  const options = new MatchOptions(false);

  try {
    let lastMatchedTarget: SnapshotNode | null = null;

    for (const sel of compiledRequired) {
      const matched =
        adapter.match(rootNode, sel, options) ?? adapter.querySelector(rootNode, sel, options);
      if (!matched) {
        return { status: "NO_MATCH" };
      }
      lastMatchedTarget = matched;
    }

    if (compiledAny.length > 0) {
      let anyMatchedTarget: SnapshotNode | null = null;
      for (const sel of compiledAny) {
        const matched =
          adapter.match(rootNode, sel, options) ?? adapter.querySelector(rootNode, sel, options);
        if (matched) {
          anyMatchedTarget = matched;
          break;
        }
      }
      if (!anyMatchedTarget) {
        return { status: "NO_MATCH" };
      }
      if (!lastMatchedTarget) {
        lastMatchedTarget = anyMatchedTarget;
      }
    }

    if (!lastMatchedTarget) {
      return { status: "NO_MATCH" };
    }

    const matchedTargetTexts =
      typeof lastMatchedTarget.text === "string" && lastMatchedTarget.text.length > 0
        ? [lastMatchedTarget.text]
        : [];
    const matchedTargetDescs =
      typeof lastMatchedTarget.desc === "string" && lastMatchedTarget.desc.length > 0
        ? [lastMatchedTarget.desc]
        : [];
    const neighborTexts = collectNeighborTexts(lastMatchedTarget, parentMap);

    return {
      status: "MATCHED",
      matchedTargetTexts,
      matchedTargetDescs,
      neighborTexts
    };
  } catch (err) {
    if (err instanceof StepLimitExceededError) {
      return { status: "TIMEOUT" };
    }
    return {
      status: "ERROR",
      message: err instanceof Error ? err.message : String(err)
    };
  }
}
