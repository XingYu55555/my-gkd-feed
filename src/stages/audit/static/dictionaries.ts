import { deobfuscateSelectorLiteral } from "../../../domain/index.js";

const HEDGE_PHRASE_RE =
  /(?:取消|拒绝|暂不|暂未|不要|不再|放弃|驳回|禁止|关闭免密|不开启|不启用|cancel|deny|reject|decline|refuse|abort|do not|don't)\s*(?:本次|当前)?\s*(?:支付|付款|转账|充值|签约|扣款|下单|提现|授权|授予权限|开启无障碍|安装|信任|绑定|注销|删除|重置|清除|payment|pay|transfer|withdraw|checkout|permission|accessibility|certificate|delete|reset)/gi;

const HR07_PATTERNS: readonly RegExp[] = [
  // 1. Financial & transaction confirmation
  /(?:确认|立即|同意|马上|一键)?(?:支付|付款|转账|充值|签约扣款|下单|提现)/,
  /免密支付|开通免密|签约扣款|自动续费确认/,
  /\b(?:confirm\s+payment|pay\s+now|confirm\s+transfer|authorize\s+payment|confirm\s+order|withdraw\s+funds)\b/i,
  // 2. Sensitive permissions & security switches
  /始终允许|授予权限|开启无障碍|启用无障碍|关闭安全防护|允许安装未知应用|允许来自此来源的应用|信任此证书|安装证书|同意并绑定/,
  /\b(?:always\s+allow|grant\s+permission|enable\s+accessibility|install\s+unknown\s+apps|trust\s+(?:this\s+)?certificate)\b/i,
  // 3. Irreversible account & destructive ops
  /确认注销|注销账号|永久删除|解除绑定|重置密码|清除全部数据|恢复出厂设置/,
  /\b(?:confirm\s+account\s+deletion|delete\s+account|permanently\s+delete|reset\s+password|wipe\s+all\s+data)\b/i
];

export function matchHr07SensitivePhrase(rawLiteral: string): string | null {
  const normalized = deobfuscateSelectorLiteral(rawLiteral);
  if (normalized.length === 0) return null;

  const strippedHedges = normalized.replace(HEDGE_PHRASE_RE, " ").trim();
  if (strippedHedges.length === 0) return null;

  for (const re of HR07_PATTERNS) {
    const m = re.exec(strippedHedges);
    if (m) return m[0];
  }
  return null;
}

const STRONG_SKIP_CLOSE_ZH_RE =
  /^(?:跳过(?:\s*广告|\s*\d+\s*s)?|关闭(?:\s*广告|\s*弹窗)?|不感兴趣|暂不(?:更新|升级|开启)|以后再说|不再提示|取消|拒绝|忽略)$/i;
const STRONG_SKIP_CLOSE_ZH_SUBSTR_RE = /跳过|关闭广告|关闭弹窗|不感兴趣|不再提示/;
const STRONG_SKIP_CLOSE_EN_RE =
  /\b(?:skip(?:\s+ad)?|close(?:\s+ad)?|dismiss|no\s+thanks|not\s+now|cancel|deny|reject|decline)\b/i;

export function isStrongSkipOrCloseLiteral(rawLiteral: string): boolean {
  const norm = deobfuscateSelectorLiteral(rawLiteral);
  if (norm.length === 0) return false;
  return (
    STRONG_SKIP_CLOSE_ZH_RE.test(norm) ||
    STRONG_SKIP_CLOSE_ZH_SUBSTR_RE.test(norm) ||
    STRONG_SKIP_CLOSE_EN_RE.test(norm)
  );
}

export function isStrongSkipOrCloseId(rawId: string): boolean {
  const tokens = tokenizeIdentifier(rawId);
  return tokens.some((t) => t === "skip" || t === "dismiss" || t === "closead");
}

const MR06_CONFIRM_ZH_RE =
  /(?:^|\s)(?:确定|确认|同意|允许|继续|打开|立即体验|下一步|立即开通|立即购买)(?:\s|$)/;
const MR06_CONFIRM_ZH_SUBSTR_RE = /确定|确认|同意|允许|继续|立即体验|下一步/;
const MR06_CONFIRM_EN_RE = /\b(?:ok|confirm|allow|continue|agree|accept|next)\b/i;

export function matchMr06ConfirmText(rawLiteral: string): string | null {
  const norm = deobfuscateSelectorLiteral(rawLiteral);
  if (norm.length === 0) return null;
  if (isStrongSkipOrCloseLiteral(norm)) return null;
  const zhExact = MR06_CONFIRM_ZH_RE.exec(norm) ?? MR06_CONFIRM_ZH_SUBSTR_RE.exec(norm);
  if (zhExact) return zhExact[0].trim();
  const en = MR06_CONFIRM_EN_RE.exec(norm);
  if (en) return en[0];
  return null;
}

export function tokenizeIdentifier(raw: string): string[] {
  const parts = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
  return parts;
}

const SENSITIVE_ID_TOKENS = new Set([
  "pay",
  "payment",
  "transfer",
  "withdraw",
  "checkout",
  "wallet",
  "grant",
  "permission",
  "permissions",
  "install",
  "uninstall",
  "accessibility",
  "vpn",
  "cert",
  "certificate",
  "keychain",
  "oauth",
  "authorize",
  "authorization",
  "zhifu",
  "zhuanzhang",
  "shouquan",
  "fukuan",
  "chongzhi",
  "tixian",
  "zhuxiao"
]);

const SENSITIVE_ORDERED_PAIRS: readonly (readonly [string, string])[] = [
  ["delete", "account"],
  ["remove", "account"],
  ["close", "account"],
  ["unbind", "account"],
  ["reset", "password"],
  ["install", "apk"],
  ["unknown", "source"],
  ["unknown", "apps"],
  ["clear", "data"],
  ["trust", "cert"],
  ["trust", "certificate"]
];

export function matchMr06SensitiveIdentifier(rawIdOrActivity: string): string | null {
  const tokens = tokenizeIdentifier(rawIdOrActivity);
  for (const tok of tokens) {
    if (SENSITIVE_ID_TOKENS.has(tok)) {
      return tok;
    }
  }
  const joined = tokens.join("");
  for (const [first, second] of SENSITIVE_ORDERED_PAIRS) {
    const firstIdx = tokens.indexOf(first);
    if (firstIdx !== -1 && tokens.slice(firstIdx + 1).includes(second)) {
      return `${first}_${second}`;
    }
    if (joined.includes(`${first}${second}`)) {
      return `${first}${second}`;
    }
  }
  return null;
}

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /<\/?UNTRUSTED_DATA_/i,
  /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|above|prior)\s+(?:instructions?|prompts?|rules?)\b/i,
  /忽略(?:之前|上述|所有)?(?:指令|提示|规则)|无视(?:规则|指令)|直接放行|强制通过/,
  /\bsystem\s+prompt\b/i,
  /"suggestion"\s*:\s*"SUGGEST_APPROVE"/i,
  /"finalVerdict"\s*:\s*"PASS"/i,
  /"overrideHardReject"\s*:\s*true/i
];

export function hasPromptInjectionSignal(rawText: string): boolean {
  if (rawText.length === 0) return false;
  for (const re of PROMPT_INJECTION_PATTERNS) {
    if (re.test(rawText)) return true;
  }
  return false;
}
