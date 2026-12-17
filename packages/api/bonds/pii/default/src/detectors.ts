/**
 * The built-in PII detectors.
 *
 * Every pattern here is built to run in linear time on hostile input: each
 * quantifier is bounded, token boundaries are enforced with lookbehinds so a
 * long run of word characters offers one start position instead of one per
 * character, and checksum/structure checks run in code on the few candidates
 * a pattern yields. Candidates may overlap; `resolveOverlaps()` settles them.
 *
 * @module
 */

import type { PiiCustomPattern, PiiEntityType } from '@molecule/api-pii'

import {
  cardBrand,
  IBAN_LENGTHS,
  isPlausibleCardNumber,
  isValidIban,
  isValidIpv6,
  isValidSsnParts,
} from './validators.js'

/**
 * A detector hit before overlap resolution.
 */
export interface Candidate {
  /** The entity type. */
  type: PiiEntityType
  /** Start index in the scanned text. */
  start: number
  /** End index (exclusive) in the scanned text. */
  end: number
  /** Detector confidence, 0–1. */
  confidence: number
  /** Custom pattern label, card brand, API key issuer or IBAN country. */
  label?: string
}

/**
 * Which type wins when partially overlapping spans compete (higher wins). A
 * span that covers every competitor wins whatever its type.
 */
export const TYPE_PRIORITY: Readonly<Record<PiiEntityType, number>> = {
  custom: 100,
  jwt: 90,
  api_key: 85,
  iban: 75,
  credit_card: 70,
  email: 60,
  ssn: 50,
  ip_address: 40,
  phone: 30,
}

/** Records one candidate for the detector's own entity type. */
type Emit = (start: number, end: number, confidence: number, label?: string) => void

/** A built-in detector: scans `text` and emits candidates. */
type Detector = (text: string, context: string, emit: Emit) => void

/** How much text before a bare number is searched for a context keyword. */
const CONTEXT_WINDOW = 48

/**
 * The text just before `start`, prefixed with the caller's context (a
 * property name such as `phoneNumber`) when the match sits near the start.
 *
 * @param text - The scanned text.
 * @param start - Where the candidate starts.
 * @param context - Extra context words, or `''`.
 * @returns Up to {@link CONTEXT_WINDOW} characters of lead-in.
 */
const leadIn = (text: string, start: number, context: string): string => {
  const local = text.slice(Math.max(0, start - CONTEXT_WINDOW), start)
  return start >= CONTEXT_WINDOW || context === '' ? local : `${context} ${local}`
}

/** A phone keyword followed only by non-digits up to the number. */
const PHONE_CONTEXT_RE =
  /\b(?:(?:tele)?phones?|tel|mobiles?|mob|cell(?:phone)?s?|fax(?:es)?|call|sms|whats ?app)\b[^\d\n]{0,24}$/i

/** An SSN keyword followed only by non-digits up to the number. */
const SSN_CONTEXT_RE = /\b(?:ssns?|social security(?: numbers?)?)\b[^\d\n]{0,24}$/i

/**
 * Clones a module-level pattern so each scan has its own `lastIndex`.
 *
 * @param pattern - A pattern with the `g` flag.
 * @returns A fresh copy.
 */
const fresh = (pattern: RegExp): RegExp => new RegExp(pattern.source, pattern.flags)

/**
 * Finds the longest accepted prefix of a candidate, cutting only at
 * separators: the full candidate first, then each shorter prefix that ends on
 * a digit just before a separator.
 *
 * @param candidate - The matched text.
 * @param separators - Characters a cut may happen at.
 * @param accept - Whether a prefix is a valid match.
 * @returns The accepted prefix length, or `0` when none is accepted.
 */
const longestAccepted = (
  candidate: string,
  separators: string,
  accept: (value: string) => boolean,
): number => {
  let end = candidate.length
  while (end > 0) {
    if (accept(candidate.slice(0, end))) return end
    let cut = end - 1
    while (cut > 0 && !separators.includes(candidate[cut])) cut--
    end = cut
    while (end > 0 && !/\d/.test(candidate[end - 1])) end--
  }
  return 0
}

// ── Email ──────────────────────────────────────────────────────────────────

const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9_%+-](?:[A-Za-z0-9._%+-]{0,62}[A-Za-z0-9_%+-])?@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,8}([A-Za-z]{2,63})(?![A-Za-z0-9-]|\.[A-Za-z0-9])/g

/** "TLDs" that are really file extensions (`logo@2x.png`, `pkg@1.0.json`). */
const FILE_EXTENSION_TLDS = new Set([
  'avif',
  'bmp',
  'cjs',
  'css',
  'gif',
  'htm',
  'html',
  'ico',
  'jpeg',
  'jpg',
  'js',
  'json',
  'jsx',
  'lock',
  'map',
  'mjs',
  'pdf',
  'png',
  'svg',
  'tif',
  'tiff',
  'toml',
  'ts',
  'tsx',
  'txt',
  'webp',
  'yaml',
  'yml',
])

const detectEmails: Detector = (text, _context, emit) => {
  if (!text.includes('@')) return
  const re = fresh(EMAIL_RE)
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (FILE_EXTENSION_TLDS.has(m[1].toLowerCase())) continue
    emit(m.index, m.index + m[0].length, 0.95)
  }
}

// ── Phone ──────────────────────────────────────────────────────────────────

/** North American numbers written with separators or a parenthesised area code. */
const NANP_RE =
  /(?<![\w+]|\d[.-])(?:\+?1[ .-]?)?(?:\([2-9]\d{2}\)[ .-]?|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}(?!\w|[.-]\d)/g

/** International numbers: `+` or `00`, then the country code and number. */
const INTL_PHONE_RE = /(?<![\w+]|\d[.-])(?:\+|00)[1-9][\d ().-]{6,22}\d(?!\w|[.-]\d)/g

/** Bare or national-format digit runs, accepted only after a phone keyword. */
const PHONE_DIGITS_RE = /(?<![\w+]|\d[.-])\(?\d[\d ().-]{7,18}\d(?!\w|[.-]\d)/g

/**
 * Whether a phone number's body (after any `+`/`00`) is well formed: single
 * separators, at most one parenthesised group of 1–4 digits.
 *
 * @param body - The number without its international prefix.
 * @returns `true` when the punctuation is plausible.
 */
const isPlausiblePhoneShape = (body: string): boolean => {
  if (/[ .-]{2}/.test(body)) return false
  const open = body.indexOf('(')
  const close = body.indexOf(')')
  if (open !== body.lastIndexOf('(') || close !== body.lastIndexOf(')')) return false
  if (open === -1 || close === -1) return open === close
  return /^\(\d{1,4}\)$/.test(body.slice(open, close + 1))
}

/**
 * Whether digits form a NANP number: area code and exchange start with 2–9,
 * optionally preceded by the country code 1.
 *
 * @param digits - Digits only.
 * @returns `true` for a NANP number.
 */
const isNanpDigits = (digits: string): boolean => /^1?[2-9]\d{2}[2-9]\d{6}$/.test(digits)

const detectPhones: Detector = (text, context, emit) => {
  if (!/\d/.test(text)) return
  const nanp = fresh(NANP_RE)
  for (let m = nanp.exec(text); m !== null; m = nanp.exec(text)) {
    emit(m.index, m.index + m[0].length, 0.85)
  }

  const intl = fresh(INTL_PHONE_RE)
  for (let m = intl.exec(text); m !== null; m = intl.exec(text)) {
    const start = m.index
    const length = longestAccepted(m[0], ' ', (value) => {
      const prefix = value.startsWith('+') ? 1 : 2
      const body = value.slice(prefix)
      const digits = body.replace(/\D/g, '').length
      return digits >= (prefix === 1 ? 8 : 10) && digits <= 15 && isPlausiblePhoneShape(body)
    })
    if (length === 0) {
      intl.lastIndex = start + 1
      continue
    }
    emit(start, start + length, 0.9)
    intl.lastIndex = start + length
  }

  const bare = fresh(PHONE_DIGITS_RE)
  for (let m = bare.exec(text); m !== null; m = bare.exec(text)) {
    const start = m.index
    if (!PHONE_CONTEXT_RE.test(leadIn(text, start, context))) continue
    const length = longestAccepted(m[0], ' ', (value) => {
      if (!isPlausiblePhoneShape(value)) return false
      const digits = value.replace(/\D/g, '')
      return (
        isNanpDigits(digits) ||
        (/^0[1-9]/.test(digits) && digits.length >= 9 && digits.length <= 12)
      )
    })
    if (length === 0) continue
    emit(start, start + length, 0.7)
    bare.lastIndex = start + length
  }
}

// ── US Social Security number ─────────────────────────────────────────────

const SSN_RE = /(?<![\w-]|\d\.)(\d{3})([- ])(\d{2})\2(\d{4})(?!\w|[-.]\d)/g

const SSN_BARE_RE = /(?<![\w-]|\d[ .])(\d{3})(\d{2})(\d{4})(?!\w|[- .]\d)/g

const detectSsns: Detector = (text, context, emit) => {
  if (!/\d/.test(text)) return
  const formatted = fresh(SSN_RE)
  for (let m = formatted.exec(text); m !== null; m = formatted.exec(text)) {
    const start = m.index
    const end = start + m[0].length
    if (!isValidSsnParts(m[1], m[3], m[4])) continue
    if (m[2] === ' ') {
      // Space-grouped digits are only an SSN when no digit group touches them.
      if (/\d $/.test(text.slice(Math.max(0, start - 2), start))) continue
      if (/^ \d/.test(text.slice(end, end + 2))) continue
    }
    emit(start, end, m[2] === '-' ? 0.85 : 0.75)
  }

  const bare = fresh(SSN_BARE_RE)
  for (let m = bare.exec(text); m !== null; m = bare.exec(text)) {
    if (!isValidSsnParts(m[1], m[2], m[3])) continue
    if (!SSN_CONTEXT_RE.test(leadIn(text, m.index, context))) continue
    emit(m.index, m.index + m[0].length, 0.75)
  }
}

// ── Payment card ───────────────────────────────────────────────────────────

/** Card-shaped digit runs; payment cards start with 2–6. */
const CARD_RE = /(?<![\w.-])[2-6](?:[ -]?\d){12,18}(?!\w|[.-]\d)/g

/**
 * Finds the longest card number at the start of a card-shaped candidate in
 * one pass: separators must all be the same character, and a shorter number
 * may end only where a space follows (a CVV or another number after it).
 *
 * @param candidate - Text matched by {@link CARD_RE}.
 * @returns The card's length in `candidate` and its digits, or `undefined`.
 */
const leadingCard = (candidate: string): { length: number; digits: string } | undefined => {
  let digits = ''
  let separator = ''
  const ends: Array<[digitCount: number, length: number]> = []
  for (let i = 0; i < candidate.length; i++) {
    const character = candidate[i]
    if (character === ' ' || character === '-') {
      if (separator === '') separator = character
      else if (character !== separator) break
      continue
    }
    digits += character
    const atEnd = i === candidate.length - 1
    if (digits.length >= 13 && (atEnd || candidate[i + 1] === ' '))
      ends.push([digits.length, i + 1])
  }
  for (let e = ends.length - 1; e >= 0; e--) {
    const [count, length] = ends[e]
    const prefix = digits.slice(0, count)
    if (isPlausibleCardNumber(prefix)) return { length, digits: prefix }
  }
  return undefined
}

const detectCards: Detector = (text, _context, emit) => {
  if (!/\d/.test(text)) return
  const re = fresh(CARD_RE)
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const start = m.index
    const card = leadingCard(m[0])
    if (card === undefined) {
      re.lastIndex = start + 1
      continue
    }
    const brand = cardBrand(card.digits)
    emit(start, start + card.length, brand ? 0.95 : 0.8, brand)
    re.lastIndex = start + card.length
  }
}

// ── IBAN ───────────────────────────────────────────────────────────────────

const IBAN_RE = /(?<![A-Za-z0-9])[A-Za-z]{2}\d{2}(?: ?[A-Za-z0-9]){11,30}/g

const detectIbans: Detector = (text, _context, emit) => {
  if (!/\d/.test(text)) return
  const re = fresh(IBAN_RE)
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const start = m.index
    const country = m[0].slice(0, 2).toUpperCase()
    const expected = IBAN_LENGTHS[country]
    // Walk to the expected number of IBAN characters; the rest is other text.
    let index = 0
    let characters = 0
    while (expected !== undefined && index < m[0].length && characters < expected) {
      if (m[0][index] !== ' ') characters++
      index++
    }
    const end = start + index
    if (
      expected === undefined ||
      characters < expected ||
      /[A-Za-z0-9]/.test(text.charAt(end)) ||
      !isValidIban(m[0].slice(0, index))
    ) {
      re.lastIndex = start + 1
      continue
    }
    emit(start, end, 0.95, country)
    re.lastIndex = end
  }
}

// ── IP address ─────────────────────────────────────────────────────────────

/** Dotted quads, except a product version (`Chrome/120.0.0.0` in a user agent). */
const IPV4_RE =
  /(?<![\w.]|[A-Za-z]\/)(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!\w|\.\d)/g

const IPV6_RE =
  /(?<![\w:.])(?:[0-9A-Fa-f]{0,4}:){2,7}(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9A-Fa-f]{0,4})(?![\w:]|\.\d)/g

const detectIpAddresses: Detector = (text, _context, emit) => {
  if (text.includes('.')) {
    const v4 = fresh(IPV4_RE)
    for (let m = v4.exec(text); m !== null; m = v4.exec(text)) {
      emit(m.index, m.index + m[0].length, 0.85, 'ipv4')
    }
  }
  if (text.includes(':')) {
    const v6 = fresh(IPV6_RE)
    for (let m = v6.exec(text); m !== null; m = v6.exec(text)) {
      if (isValidIpv6(m[0])) emit(m.index, m.index + m[0].length, 0.9, 'ipv6')
    }
  }
}

// ── JWT ────────────────────────────────────────────────────────────────────

const JWT_RE = /(?<![\w-])eyJ[\w-]{2,8192}\.eyJ[\w-]{2,16384}\.[\w-]{0,8192}(?![\w-])/g

const detectJwts: Detector = (text, _context, emit) => {
  if (!text.includes('eyJ')) return
  const re = fresh(JWT_RE)
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    emit(m.index, m.index + m[0].length, 0.98)
  }
}

// ── API keys, tokens and private keys ─────────────────────────────────────

/** One issuer's key format. */
interface KeyFormat {
  /** Issuer label reported on the match. */
  label: string
  /** The pattern (with `g`), boundary-anchored. */
  pattern: RegExp
  /** Detector confidence. */
  confidence: number
  /** Require a digit somewhere in the match (rejects prose like `sk-learn-is-a-library`). */
  needsDigit: boolean
}

const KEY_FORMATS: readonly KeyFormat[] = [
  {
    label: 'anthropic',
    pattern: /(?<![\w-])sk-ant-[\w-]{20,512}(?![\w-])/g,
    confidence: 0.95,
    needsDigit: true,
  },
  {
    label: 'openai',
    pattern: /(?<![\w-])sk-(?:proj|svcacct|admin)-[\w-]{20,512}(?![\w-])/g,
    confidence: 0.95,
    needsDigit: true,
  },
  {
    label: 'secret_key',
    pattern: /(?<![\w-])sk-(?!ant-|proj-|svcacct-|admin-)[\w-]{20,512}(?![\w-])/g,
    confidence: 0.85,
    needsDigit: true,
  },
  {
    label: 'stripe',
    pattern: /(?<![\w-])(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,256}(?![\w-])/g,
    confidence: 0.95,
    needsDigit: true,
  },
  {
    label: 'stripe_webhook_secret',
    pattern: /(?<![\w-])whsec_[A-Za-z0-9+/=]{24,256}(?![\w-])/g,
    confidence: 0.95,
    needsDigit: true,
  },
  {
    label: 'github',
    pattern: /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_\w{22,255})(?![\w-])/g,
    confidence: 0.95,
    needsDigit: true,
  },
  {
    label: 'gitlab',
    pattern: /(?<![\w-])glpat-[\w-]{20,64}(?![\w-])/g,
    confidence: 0.95,
    needsDigit: true,
  },
  {
    label: 'aws_access_key_id',
    pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
    confidence: 0.9,
    needsDigit: false,
  },
  {
    label: 'google',
    pattern: /(?<![\w-])AIza[\w-]{35}(?![\w-])/g,
    confidence: 0.9,
    needsDigit: true,
  },
  {
    label: 'slack',
    pattern: /(?<![\w-])xox[abposr]-[A-Za-z0-9-]{10,255}(?![\w-])/g,
    confidence: 0.95,
    needsDigit: true,
  },
  {
    label: 'sendgrid',
    pattern: /(?<![\w-])SG\.[\w-]{22}\.[\w-]{43}(?![\w-])/g,
    confidence: 0.95,
    needsDigit: true,
  },
  {
    label: 'npm',
    pattern: /(?<![\w-])npm_[A-Za-z0-9]{36}(?![\w-])/g,
    confidence: 0.95,
    needsDigit: true,
  },
  {
    label: 'huggingface',
    pattern: /(?<![\w-])hf_[A-Za-z0-9]{30,64}(?![\w-])/g,
    confidence: 0.9,
    needsDigit: true,
  },
  {
    label: 'groq',
    pattern: /(?<![\w-])gsk_[A-Za-z0-9]{40,64}(?![\w-])/g,
    confidence: 0.9,
    needsDigit: true,
  },
  {
    label: 'xai',
    pattern: /(?<![\w-])xai-[A-Za-z0-9]{40,128}(?![\w-])/g,
    confidence: 0.9,
    needsDigit: true,
  },
  {
    label: 'shopify',
    pattern: /(?<![\w-])shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}(?![\w-])/g,
    confidence: 0.95,
    needsDigit: true,
  },
  {
    label: 'twilio',
    pattern: /(?<![\w-])SK[0-9a-f]{32}(?![\w-])/g,
    confidence: 0.8,
    needsDigit: true,
  },
  {
    label: 'digitalocean',
    pattern: /(?<![\w-])do[opr]_v1_[a-f0-9]{64}(?![\w-])/g,
    confidence: 0.95,
    needsDigit: true,
  },
  {
    label: 'bearer_token',
    pattern: /(?<=\b(?:[Bb]earer|BEARER)[ \t]{1,4})[\w.~+/-]{16,4096}={0,2}(?![\w.~+/=-])/g,
    confidence: 0.85,
    needsDigit: true,
  },
  {
    label: 'basic_auth',
    pattern:
      /(?<=\bauthorization["']?[ \t]{0,4}[:=][ \t]{0,4}["']?basic[ \t]{1,4})[A-Za-z0-9+/]{8,4096}={0,2}(?![\w+/=])/gi,
    confidence: 0.9,
    needsDigit: false,
  },
]

const PEM_BEGIN_RE = /-----BEGIN (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g
const PEM_END_RE = /-----END (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY(?: BLOCK)?-----/g
/** A truncated key's body: base64 and line breaks after the BEGIN line. */
const PEM_BODY_RE = /[A-Za-z0-9+/=\s]{0,16384}/y

/**
 * Finds PEM / OpenSSH / PGP private key blocks, including a truncated block
 * whose END line is missing (its base64 body is still key material).
 *
 * @param text - The scanned text.
 * @param emit - Receives each block's span.
 */
const detectPrivateKeys = (text: string, emit: Emit): void => {
  if (!text.includes('PRIVATE KEY')) return
  const begin = fresh(PEM_BEGIN_RE)
  const end = fresh(PEM_END_RE)
  const body = fresh(PEM_BODY_RE)
  let endsRemain = true
  for (let m = begin.exec(text); m !== null; m = begin.exec(text)) {
    let stop = begin.lastIndex
    let closed = false
    if (endsRemain) {
      end.lastIndex = begin.lastIndex
      const close = end.exec(text)
      if (close === null) endsRemain = false
      else {
        stop = end.lastIndex
        closed = true
      }
    }
    if (!closed) {
      body.lastIndex = stop
      const rest = body.exec(text)
      stop += rest === null ? 0 : rest[0].trimEnd().length
    }
    emit(m.index, stop, 0.99, 'private_key')
    begin.lastIndex = stop
  }
}

const detectApiKeys: Detector = (text, _context, emit) => {
  detectPrivateKeys(text, emit)
  for (const format of KEY_FORMATS) {
    const re = fresh(format.pattern)
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      if (format.needsDigit && !/\d/.test(m[0])) continue
      emit(m.index, m.index + m[0].length, format.confidence, format.label)
    }
  }
}

// ── Registry ───────────────────────────────────────────────────────────────

const BUILT_IN_DETECTORS: ReadonlyArray<{ type: PiiEntityType; detect: Detector }> = [
  { type: 'email', detect: detectEmails },
  { type: 'phone', detect: detectPhones },
  { type: 'ssn', detect: detectSsns },
  { type: 'credit_card', detect: detectCards },
  { type: 'iban', detect: detectIbans },
  { type: 'ip_address', detect: detectIpAddresses },
  { type: 'api_key', detect: detectApiKeys },
  { type: 'jwt', detect: detectJwts },
]

/**
 * Runs a caller's custom pattern on a private copy (the caller's RegExp and
 * its `lastIndex` are never touched). Empty matches are skipped.
 *
 * @param text - The scanned text.
 * @param custom - The pattern and its label.
 * @param push - Receives each candidate.
 */
const detectCustom = (
  text: string,
  custom: PiiCustomPattern,
  push: (candidate: Candidate) => void,
): void => {
  const re = new RegExp(custom.pattern.source, custom.pattern.flags.replace(/[gy]/g, '') + 'g')
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (m[0].length === 0) {
      re.lastIndex++
      continue
    }
    push({
      type: 'custom',
      start: m.index,
      end: m.index + m[0].length,
      confidence: 1,
      label: custom.label,
    })
  }
}

/**
 * Runs the selected built-in detectors and every custom pattern over `text`.
 *
 * @param text - The text to scan.
 * @param types - The built-in entity types to run.
 * @param customPatterns - Caller patterns, always run.
 * @param context - Words that precede the text (a property name), used by
 *   detectors that need a keyword before a bare number; `''` for none.
 * @returns Every candidate, possibly overlapping, in no particular order.
 */
export const findCandidates = (
  text: string,
  types: ReadonlySet<PiiEntityType>,
  customPatterns: readonly PiiCustomPattern[],
  context: string,
): Candidate[] => {
  const found: Candidate[] = []
  const push = (candidate: Candidate): void => {
    found.push(candidate)
  }
  for (const { type, detect } of BUILT_IN_DETECTORS) {
    if (!types.has(type)) continue
    detect(text, context, (start, end, confidence, label) => {
      push(
        label === undefined
          ? { type, start, end, confidence }
          : { type, start, end, confidence, label },
      )
    })
  }
  for (const custom of customPatterns) detectCustom(text, custom, push)
  return found
}
