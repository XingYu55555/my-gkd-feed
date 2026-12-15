import JSON5 from "json5";
import { ErrorCode, IsolatedError } from "../contracts/index.js";

export const MAX_JSON_DEPTH = 32;

const POISON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeAndCheckDepth(value: unknown, depth: number, maxDepth: number): unknown {
  if (depth > maxDepth) {
    throw new IsolatedError(
      ErrorCode.ERR_MAX_DEPTH_EXCEEDED,
      `JSON5 nesting depth ${depth} exceeds maxJsonDepth ${maxDepth}`
    );
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  if (Array.isArray(value)) {
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = sanitizeAndCheckDepth(value[i], depth + 1, maxDepth);
    }
    return out;
  }

  const record = value as Record<string, unknown>;
  const cleanObj: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(record)) {
    if (POISON_KEYS.has(key)) {
      continue;
    }
    const child = record[key];
    Object.defineProperty(cleanObj, key, {
      value: sanitizeAndCheckDepth(child, depth + 1, maxDepth),
      writable: true,
      enumerable: true,
      configurable: true
    });
  }
  return cleanObj;
}

export function parseSafeJson5<T = unknown>(rawText: string, maxDepth: number = MAX_JSON_DEPTH): T {
  const withoutBom = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;

  let parsed: unknown;
  try {
    parsed = JSON5.parse(withoutBom);
  } catch (err) {
    throw new IsolatedError(
      ErrorCode.ERR_INVALID_JSON5,
      `Invalid JSON5 syntax: ${err instanceof Error ? err.message : String(err)}`,
      undefined,
      err
    );
  }

  return sanitizeAndCheckDepth(parsed, 1, maxDepth) as T;
}
