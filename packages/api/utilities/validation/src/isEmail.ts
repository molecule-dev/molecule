const STRICT_LOCAL_SEGMENT = /^[^<>()[\]\\.,;:\s@"]+$/
const STRICT_IPV4_DOMAIN = /^\[?\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\]?$/
const STRICT_DOMAIN_LABEL = /^[a-zA-Z0-9-]+$/
const STRICT_DOMAIN_TLD = /^[a-zA-Z]{2,}$/

/**
 * Linear-time basic email check (`local@domain.tld`, no whitespace, single `@`).
 *
 * @param value - Candidate email string.
 * @returns `true` if `value` has a valid basic email structure.
 */
function isEmailBasic(value: string): boolean {
  if (value.length === 0 || /\s/.test(value)) return false
  const at = value.indexOf('@')
  if (at <= 0 || value.indexOf('@', at + 1) !== -1) return false
  const dot = value.lastIndexOf('.')
  return dot > at + 1 && dot < value.length - 1
}

/**
 * Linear-time strict RFC-style email check (supports quoted local parts and IPv4 domains,
 * immune to polynomial/exponential regex backtracking).
 *
 * @param value - Candidate email string.
 * @returns `true` if `value` matches the strict email format.
 */
function isEmailStrict(value: string): boolean {
  const at = value.lastIndexOf('@')
  if (at <= 0 || at >= value.length - 1) return false
  const local = value.slice(0, at)
  const domain = value.slice(at + 1)

  if (local.startsWith('"') && local.endsWith('"')) {
    if (local.length < 3 || /[\r\n]/.test(local)) return false
  } else {
    const segments = local.split('.')
    if (!segments.every((seg) => STRICT_LOCAL_SEGMENT.test(seg))) return false
  }

  if (STRICT_IPV4_DOMAIN.test(domain)) return true
  const labels = domain.split('.')
  if (labels.length < 2) return false
  const tld = labels[labels.length - 1]
  if (!tld || !STRICT_DOMAIN_TLD.test(tld)) return false
  for (let i = 0; i < labels.length - 1; i += 1) {
    if (!STRICT_DOMAIN_LABEL.test(labels[i])) return false
  }
  return true
}

/**
 * Linear-time check for determining whether a value is a valid email address string.
 *
 * Accepts `unknown` and acts as a TypeScript type guard (`value is string`).
 *
 * @param value - The value to check.
 * @param strict - Whether to use the stricter RFC-style format check.
 * @returns `true` if `value` is a valid email string.
 */
export const isEmail = (value: unknown, strict?: boolean): value is string =>
  typeof value === 'string' && (strict ? isEmailStrict(value) : isEmailBasic(value))
