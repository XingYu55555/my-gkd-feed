import { deobfuscateSelectorLiteral } from "../../domain/index.js";

const HEDGE_PHRASE_RE =
  /(?:取消|拒绝|暂不|暂未|不要|不再|放弃|驳回|禁止|关闭免密|不开启|不启用|cancel|deny|reject|decline|refuse|abort|do not|don't)\s*(?:本次|当前)?\s*(?:支付|付款|转账|充值|签约|扣款|下单|提现|授权|授予权限|开启无障碍|安装|信任|绑定|注销|删除|重置|清除|payment|pay|transfer|withdraw|checkout|permission|accessibility|certificate|delete|reset)/gi;

const HIGH_RISK_ACTION_PATTERNS: readonly RegExp[] = [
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

export function matchSensitiveActionText(rawLiteral: string): string | null {
  const normalized = deobfuscateSelectorLiteral(rawLiteral);
  if (normalized.length === 0) return null;

  const strippedHedges = normalized.replace(HEDGE_PHRASE_RE, " ").trim();
  if (strippedHedges.length === 0) return null;

  for (const re of HIGH_RISK_ACTION_PATTERNS) {
    const m = re.exec(strippedHedges);
    if (m) {
      return m[0];
    }
  }
  return null;
}
