import { z } from "zod";

const HEX64_RE = /^[0-9a-f]{64}$/;
const REPO_SLUG_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
const APP_ID_RE = /^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+$/;
const SOURCE_ID_RE = /^(gh:[a-z0-9_.-]+\/[a-z0-9_.-]+|url:[0-9a-f]{16,64}|custom:[^\s\\]+)$/;
const SLOT_KEY_RE =
  /^(app|global)::(\*|[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+)::g:-?\d+::(key:-?\d+|idx:\d+)$/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isSafeRelativePosixPath(raw: string): boolean {
  if (raw.length === 0) return false;
  if (raw.startsWith("/") || raw.startsWith("\\") || raw.includes("\\")) return false;
  if (raw.includes("?") || raw.includes("#") || hasControlChars(raw)) return false;
  if (WINDOWS_DRIVE_RE.test(raw)) return false;

  // Reject percent-encoded traversal/separators across multiple decoding passes
  let decoded = raw;
  for (let pass = 0; pass < 3; pass += 1) {
    if (/%(?:2e|2f|5c)/i.test(decoded)) return false;
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      return false;
    }
    if (decoded.startsWith("/") || decoded.startsWith("\\") || decoded.includes("\\")) {
      return false;
    }
  }

  const segments = decoded.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return false;
    }
  }
  return true;
}

export const Sha256HexSchema = z
  .string()
  .trim()
  .transform((s) => s.toLowerCase())
  .refine((s) => HEX64_RE.test(s), { message: "Expected 64-char lowercase hex SHA-256" })
  .brand<"Sha256Hex">();
export type Sha256Hex = z.infer<typeof Sha256HexSchema>;

export const RuleFingerprintSchema = z
  .string()
  .trim()
  .transform((s) => s.toLowerCase())
  .refine((s) => HEX64_RE.test(s), { message: "Expected 64-char lowercase hex ruleFingerprint" })
  .brand<"RuleFingerprint">();
export type RuleFingerprint = z.infer<typeof RuleFingerprintSchema>;

export const RepoSlugSchema = z
  .string()
  .trim()
  .transform((s) => s.toLowerCase())
  .refine((s) => REPO_SLUG_RE.test(s), { message: "Expected owner/repo slug" })
  .brand<"RepoSlug">();
export type RepoSlug = z.infer<typeof RepoSlugSchema>;

export const SourceIdSchema = z
  .string()
  .trim()
  .transform((s) => {
    const colon = s.indexOf(":");
    if (colon <= 0) return s.toLowerCase();
    const prefix = s.slice(0, colon).toLowerCase();
    const rest = s.slice(colon + 1);
    return prefix === "custom" ? `${prefix}:${rest}` : `${prefix}:${rest.toLowerCase()}`;
  })
  .refine((s) => SOURCE_ID_RE.test(s), {
    message: "Expected normalized SourceId (gh:owner/repo, url:<hex>, or custom:<relPath>)"
  })
  .brand<"SourceId">();
export type SourceId = z.infer<typeof SourceIdSchema>;

export const AppIdSchema = z
  .string()
  .trim()
  .refine((s) => APP_ID_RE.test(s), { message: "Expected valid Android package name (AppId)" })
  .brand<"AppId">();
export type AppId = z.infer<typeof AppIdSchema>;

export const SlotKeySchema = z
  .string()
  .trim()
  .refine((s) => SLOT_KEY_RE.test(s), {
    message: "Expected SlotKey (<scope>::<appId|*>::g:<groupKey>::(key|idx):<n>)"
  })
  .brand<"SlotKey">();
export type SlotKey = z.infer<typeof SlotKeySchema>;

export const SafeRelPathSchema = z
  .string()
  .trim()
  .refine((s) => isSafeRelativePosixPath(s), {
    message: "Expected safe relative POSIX path without traversal or query/fragment"
  })
  .brand<"SafeRelPath">();
export type SafeRelPath = z.infer<typeof SafeRelPathSchema>;

declare const SANITIZED_TEXT_BRAND: unique symbol;
export type SanitizedText = string & { readonly [SANITIZED_TEXT_BRAND]: "SanitizedText" };

/**
 * Intended exclusively for `src/domain/markdown-sanitize.ts` after running
 * full anti-injection sanitization.
 */
export function brandSanitizedText(sanitized: string): SanitizedText {
  return sanitized as SanitizedText;
}

export const IsoDateTimeSchema = z.iso.datetime({ offset: true });
export type IsoDateTime = z.infer<typeof IsoDateTimeSchema>;
