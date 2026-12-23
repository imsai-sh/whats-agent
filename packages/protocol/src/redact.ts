/**
 * 把文字里看起来像密钥的内容换成占位符。Agent 会读文件、跑命令，输出里很容易带出凭据，
 * 而群里可能有外人。只认格式明确的密钥，宁可漏掉不确定的，也不把正常内容改坏。
 */

const HIDDEN = '[已隐藏密钥]'

const SECRETS = [
  // 私钥块。输出可能被截断，没有结尾标记时一直隐藏到末尾
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g,
  /\bsk-(?:ant|proj|svcacct|or)-[\w-]{16,}/g,
  /\bsk-[A-Za-z0-9]{32,}/g,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/g,
  /\bwhsec_[A-Za-z0-9+/=]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_\w{30,}/g,
  /\bglpat-[\w-]{20,}/g,
  /\bnpm_[A-Za-z0-9]{36}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\bAIza[\w-]{35}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bLTAI[A-Za-z0-9]{12,}/g,
  /\bxox[abeprs]-[\w-]{10,}/g,
  /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/g,
  /\baim[ors]?_[\w-]{20,}/g,
]

/** 保留前后文，只隐藏中间的值：环境变量赋值、连接串里的密码 */
const VALUES = [
  /\b([A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Z0-9_]*["']?\s*[=:]\s*["']?)(?!process\.|import\.|\$|<|\[)[^\s"',;]{12,}/g,
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s/@]{3,}(?=@)/g,
]

export function redact(text: string): string {
  for (const re of SECRETS) text = text.replace(re, HIDDEN)
  for (const re of VALUES) text = text.replace(re, `$1${HIDDEN}`)
  return text
}
