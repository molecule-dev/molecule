/**
 * UI utility functions for molecule.dev.
 *
 * @module
 */

import type { StyleCondition } from './primitives.js'
import type { ClassMapValue, UIClassMap } from './types.js'

/**
 * Overrides for extending a UIClassMap.
 *
 * Can be a partial map of token replacements, or a function that receives
 * the base ClassMap and returns overrides (useful for extending resolver
 * functions while preserving the base behavior).
 *
 * @example Static overrides (replace tokens):
 * ```typescript
 * const overrides = {
 *   page: 'my-dark-page my-page-text',
 *   cardInteractive: 'my-card-hover my-card-transition',
 * }
 * ```
 *
 * @example Function overrides (extend resolvers):
 * ```typescript
 * const overrides = (base) => ({
 *   button: (opts) => base.cn(base.button(opts), 'my-rounded-button'),
 *   page: base.cn(base.page, 'my-monospace'),
 * })
 * ```
 */
export type ClassMapOverrides = Partial<UIClassMap> | ((base: UIClassMap) => Partial<UIClassMap>)

/**
 * Creates a new UIClassMap by extending a base ClassMap with overrides.
 *
 * Overrides can be a plain object (for replacing specific tokens/resolvers)
 * or a function that receives the base map (for extending resolvers while
 * preserving base behavior).
 *
 * @param base - The base UIClassMap to extend
 * @param overrides - Token overrides (object or function returning object)
 * @returns A new UIClassMap with overrides applied
 *
 * @example Replace static tokens:
 * ```typescript
 * import { classMap } from '`@molecule/app-ui-tailwind`'
 * import { extendClassMap, setClassMap } from '`@molecule/app-ui`'
 *
 * setClassMap(extendClassMap(classMap, {
 *   page: 'my-dark-page my-page-text',
 *   headerBar: 'my-header-dark my-header-border',
 *   cardInteractive: 'my-card-hover my-card-transition',
 * }))
 * ```
 *
 * @example Extend resolver functions:
 * ```typescript
 * setClassMap(extendClassMap(classMap, (base) => ({
 *   button: (opts) => base.cn(base.button(opts), 'my-rounded-button'),
 *   card: (opts) => base.cn(base.card(opts), 'my-elevated-card'),
 *   badge: (opts) => base.cn(base.badge(opts), 'my-monospace-badge'),
 * })))
 * ```
 *
 * @example Combine both patterns:
 * ```typescript
 * setClassMap(extendClassMap(classMap, (base) => ({
 *   // Extend a resolver (add to base output)
 *   button: (opts) => base.cn(base.button(opts), 'my-rounded-button'),
 *   // Replace a static token entirely
 *   page: 'my-dark-page my-green-text my-monospace',
 *   // Replace a resolver entirely
 *   spinner: () => 'my-pulse-animation my-spinner-size my-spinner-shape',
 * })))
 * ```
 */
export function extendClassMap(base: UIClassMap, overrides: ClassMapOverrides): UIClassMap {
  const resolved = typeof overrides === 'function' ? overrides(base) : overrides
  return { ...base, ...resolved }
}

/**
 * Every required callable key of {@link UIClassMap}, enforced by the compiler so
 * {@link createEchoClassMap} always returns real functions for methods and real
 * strings for static tokens.
 */
type RequiredCallableKey = {
  [K in keyof UIClassMap]-?: undefined extends UIClassMap[K]
    ? never
    : UIClassMap[K] extends (...args: never[]) => unknown
      ? K
      : never
}[keyof UIClassMap]

const ECHO_CALLABLE_KEYS: Record<RequiredCallableKey, true> = {
  accentCard: true,
  accentCardLabel: true,
  accentColor: true,
  accordion: true,
  alert: true,
  alertLeftAccent: true,
  alignItems: true,
  alignSelf: true,
  animation: true,
  appStyle: true,
  aspectRatio: true,
  avatar: true,
  backdropBlur: true,
  badge: true,
  bgAttachment: true,
  bgClip: true,
  bgColor: true,
  bgGradient: true,
  bgImage: true,
  bgPosition: true,
  bgRepeat: true,
  bgSize: true,
  bgTone: true,
  blur: true,
  borderColor: true,
  borderSpacing: true,
  borderStyle: true,
  borderTone: true,
  borderWidth: true,
  boxSizing: true,
  brightness: true,
  button: true,
  card: true,
  cardPadding: true,
  caretColor: true,
  checkbox: true,
  cn: true,
  columnEnd: true,
  columnGap: true,
  columnSpan: true,
  columnStart: true,
  container: true,
  content: true,
  cornerRadii: true,
  cornerRadius: true,
  cursor: true,
  decorationColor: true,
  decorationThickness: true,
  display: true,
  divider: true,
  dividerColor: true,
  dropShadow: true,
  duration: true,
  ease: true,
  enter: true,
  exit: true,
  fieldLabelInside: true,
  fillColor: true,
  flex: true,
  flexBasis: true,
  flexDirection: true,
  flexFactor: true,
  flexGrow: true,
  flexShrink: true,
  flexWrap: true,
  fontFamily: true,
  fontWeight: true,
  gap: true,
  gradientDirection: true,
  gradientFrom: true,
  gradientTo: true,
  gradientVia: true,
  grayscale: true,
  grid: true,
  gridAutoTracks: true,
  gridColumns: true,
  gridRows: true,
  gridTemplate: true,
  h: true,
  hiddenBelow: true,
  hiddenFrom: true,
  input: true,
  inset: true,
  justifyContent: true,
  justifyItems: true,
  justifySelf: true,
  label: true,
  letterSpacing: true,
  lineClamp: true,
  lineHeight: true,
  listStyle: true,
  maxH: true,
  maxW: true,
  minH: true,
  minW: true,
  mixBlend: true,
  modal: true,
  objectFit: true,
  objectPosition: true,
  offset: true,
  opacity: true,
  order: true,
  outline: true,
  outlineColor: true,
  outlineOffset: true,
  outlineStyle: true,
  overflow: true,
  pagination: true,
  placeItems: true,
  pointerEvents: true,
  position: true,
  progress: true,
  progressBar: true,
  progressColor: true,
  progressHeight: true,
  radio: true,
  radioGroupLayout: true,
  resize: true,
  ring: true,
  ringColor: true,
  ringOffset: true,
  ringOffsetColor: true,
  rotate: true,
  rotateX: true,
  rotateY: true,
  rowGap: true,
  rowSpan: true,
  scale: true,
  scrollBehavior: true,
  scrollMargin: true,
  select: true,
  separator: true,
  shadow: true,
  shadowColor: true,
  skeleton: true,
  skewX: true,
  skewY: true,
  snapAlign: true,
  snapStrictness: true,
  snapType: true,
  sp: true,
  spaceBetween: true,
  spacer: true,
  spinner: true,
  stack: true,
  strokeColor: true,
  strokeWidth: true,
  switchBase: true,
  switchTrack: true,
  switchThumb: true,
  tableBorders: true,
  tabsContent: true,
  tabsList: true,
  tabsTrigger: true,
  textAlign: true,
  textColor: true,
  textDecoration: true,
  textSize: true,
  textTone: true,
  textTransform: true,
  textWrap: true,
  textarea: true,
  toast: true,
  toastContainer: true,
  tooltip: true,
  touchAction: true,
  transformOrigin: true,
  transition: true,
  translateX: true,
  translateY: true,
  underlineOffset: true,
  userSelect: true,
  verticalAlign: true,
  visibility: true,
  w: true,
  when: true,
  whiteSpace: true,
  wordBreak: true,
  zIndex: true,
}

/** Formats one value for an echoing token, with object keys sorted for deterministic output. */
function formatEchoArg(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (Array.isArray(value)) return `[${value.map(formatEchoArg).join(',')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
    return entries.map(([key, entry]) => `${key}=${formatEchoArg(entry)}`).join(',')
  }
  return String(value)
}

/** Flattens {@link ClassMapValue} arguments the same way `cn` joins them. */
function joinEchoClasses(values: readonly ClassMapValue[]): string {
  const parts: string[] = []
  const visit = (value: ClassMapValue): void => {
    if (!value) return
    if (typeof value === 'string') {
      if (value.trim()) parts.push(value.trim())
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item)
    } else if (typeof value === 'object') {
      for (const [key, active] of Object.entries(value)) {
        if (active && key.trim()) parts.push(key.trim())
      }
    }
  }
  for (const value of values) visit(value)
  return parts.join(' ')
}

/**
 * Creates a styling-library-agnostic {@link UIClassMap} for unit tests that echoes each member
 * name and its arguments as deterministic class tokens (e.g. `cm.surface` → `'surface'`,
 * `cm.bgColor('primary', 10)` → `'bgColor(primary,10)'`,
 * `cm.when({ on: 'hover' }).textColor('primary')` → `'when(on=hover):textColor(primary)'`).
 *
 * Unlike ad-hoc proxy stubs, every static token is a real `string` and every method is a real
 * `function`, `cm.cn(...)` joins strings/arrays/records, `cm.sp({ ... })` returns a style object
 * while `cm.sp('p', 4)` returns `'sp(p,4)'`, and `cm.when(...)` chains cleanly.
 *
 * @param overrides - Optional token or method overrides layered on top of the echoing defaults.
 * @returns A complete {@link UIClassMap} suitable for tests with zero styling-library dependency.
 *
 * @example
 * ```typescript
 * import { createEchoClassMap, setClassMap } from '@molecule/app-ui'
 *
 * beforeEach(() => {
 *   setClassMap(createEchoClassMap())
 * })
 * ```
 */
export function createEchoClassMap(overrides: Partial<UIClassMap> = {}): UIClassMap {
  const makeView = (prefix: string, includeOverrides: boolean): UIClassMap =>
    new Proxy({} as UIClassMap, {
      get(_target, prop): unknown {
        if (typeof prop === 'symbol') return undefined
        if (includeOverrides && Object.hasOwn(overrides, prop)) {
          return overrides[prop as keyof UIClassMap]
        }
        if (prop === 'cn') {
          return (...classes: ClassMapValue[]): string => joinEchoClasses(classes)
        }
        if (prop === 'when') {
          return (condition: StyleCondition): UIClassMap => {
            const label = formatEchoArg(condition)
            const next = label ? `${prefix}when(${label}):` : prefix
            return makeView(next, false)
          }
        }
        if (prop === 'sp') {
          return (first: unknown, second?: unknown): string | Record<string, string> => {
            if (typeof first === 'object' && first !== null) return {}
            const args = second === undefined ? [first] : [first, second]
            return `${prefix}sp(${args.map(formatEchoArg).join(',')})`
          }
        }
        if (Object.hasOwn(ECHO_CALLABLE_KEYS, prop)) {
          return (...args: unknown[]): string => {
            const shown = args.filter((arg) => arg !== undefined).map(formatEchoArg)
            return shown.length ? `${prefix}${prop}(${shown.join(',')})` : `${prefix}${prop}()`
          }
        }
        if (
          prop === 'splitForNative' ||
          prop === 'renderNativeTextColor' ||
          prop === 'nativeBlockTags' ||
          prop === 'nativeBreakpoints' ||
          prop === 'nativeButtonText' ||
          prop === 'nativeRootText'
        ) {
          return undefined
        }
        return `${prefix}${prop}`
      },
    })
  return makeView('', true)
}
