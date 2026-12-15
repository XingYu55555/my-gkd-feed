import { brandSanitizedText, type SanitizedText } from "../contracts/index.js";

const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\([^)]*\)/g;
const HTML_TAG_RE = /<\/?[a-zA-Z_][^>]*>/g;
const UNTRUSTED_DELIMITER_RE = /<\/?UNTRUSTED_DATA_[A-Za-z0-9_-]*>?/gi;
const ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += " ";
    } else if (code >= 0x20 && code !== 0x7f) {
      out += input[i] ?? "";
    }
  }
  return out;
}

export function truncateCodepoints(input: string, maxCodepoints: number): string {
  if (maxCodepoints <= 0) return "";
  const codepoints = Array.from(input);
  if (codepoints.length <= maxCodepoints) {
    return input;
  }
  if (maxCodepoints <= 3) {
    return codepoints.slice(0, maxCodepoints).join("");
  }
  return `${codepoints.slice(0, maxCodepoints - 1).join("")}…`;
}

export function sanitizeUntrustedField(raw: string, maxCodepoints: number = 120): SanitizedText {
  let text = raw
    .replace(ZERO_WIDTH_RE, "")
    .replace(UNTRUSTED_DELIMITER_RE, "[delimiter-stripped]")
    .replace(MARKDOWN_IMAGE_RE, "[image-stripped]")
    .replace(HTML_TAG_RE, "")
    .replace(/```+/g, "'''")
    .replace(/`/g, "'");

  text = stripControlChars(text).replace(/\s+/g, " ").trim();

  // Neutralize leading Markdown block syntax if an inline field starts with it
  text = text.replace(/^[#>]+\s*/, "");

  return brandSanitizedText(truncateCodepoints(text, maxCodepoints));
}

export function sanitizeMarkdownBlock(trustedContent: string): SanitizedText {
  // Final safety pass ensuring no external image syntax or fake untrusted delimiters exist
  const cleaned = trustedContent
    .replace(MARKDOWN_IMAGE_RE, "[image-stripped]")
    .replace(UNTRUSTED_DELIMITER_RE, "[delimiter-stripped]");
  return brandSanitizedText(cleaned);
}
