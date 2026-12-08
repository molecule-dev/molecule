/**
 * A React Native {@link UIClassMap} bond with zero Tailwind and zero NativeWind
 * dependency: every ClassMap call emits opaque `rn:*` token IDs, and
 * `splitForNative` resolves them directly into React Native `ViewStyle` and
 * `TextStyle` objects (`viewStyle` / `textStyle`), proving that native Molecule
 * components are completely decoupled from Tailwind/NativeWind.
 *
 * @module
 */

import {
  type ClassMapValue,
  createEchoClassMap,
  type FlexClassOptions,
  type Measure,
  type NativeClassSplit,
  type SpacingProperty,
  type SpacingScale,
  type UIClassMap,
} from '@molecule/app-ui'

/** Concrete RGB/hex theme palette for React Native (matching `@molecule/app-ui-tailwind/theme.css`). */
const NATIVE_COLORS: Readonly<Record<string, string>> = {
  primary: '#4070e0',
  'on-primary': '#ffffff',
  secondary: '#808080',
  'on-secondary': '#ffffff',
  background: '#f6f6f6',
  surface: '#ffffff',
  'surface-secondary': '#f8f8f8',
  'on-surface': '#333333',
  foreground: '#333333',
  'foreground-muted': '#686868',
  border: '#e0e0e0',
  error: '#d02000',
  'on-error': '#ffffff',
  success: '#309000',
  'on-success': '#ffffff',
  white: '#ffffff',
  black: '#000000',
  transparent: 'transparent',
}

/** Named font sizes and line heights in React Native dp. */
const NATIVE_TEXT_SIZES: Readonly<Record<string, readonly [number, number]>> = {
  xs: [12, 16],
  sm: [14, 20],
  base: [16, 24],
  lg: [18, 28],
  xl: [20, 28],
  '2xl': [24, 32],
}

/** Named font weights in React Native format. */
const NATIVE_FONT_WEIGHTS: Readonly<Record<string, string>> = {
  thin: '100',
  extralight: '200',
  light: '300',
  normal: '400',
  medium: '500',
  semibold: '600',
  bold: '700',
  extrabold: '800',
  black: '900',
}

/** Named corner radii in dp. */
const NATIVE_RADII: Readonly<Record<string, number>> = {
  none: 0,
  sm: 2,
  default: 4,
  md: 6,
  lg: 8,
  xl: 12,
  '2xl': 16,
  '3xl': 24,
  full: 9999,
}

const FLEX_GAPS: Readonly<Record<string, number>> = {
  none: 0,
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
}

/** Converts a spacing step (4dp per step) or {@link Measure} into a React Native dimension. */
const toDp = (value: number | string | Measure): number | string | undefined => {
  if (typeof value === 'number') return value * 4
  if (typeof value === 'string') return value === 'full' ? '100%' : undefined
  if ('px' in value) return value.px
  if ('rem' in value) return value.rem * 16
  if ('em' in value) return value.em * 16
  return undefined
}

const joinTokens = (...values: ClassMapValue[]): string => {
  const out: string[] = []
  const visit = (value: ClassMapValue): void => {
    if (!value) return
    if (typeof value === 'string') {
      if (value.trim()) out.push(value.trim())
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item)
    } else if (typeof value === 'object') {
      for (const [k, active] of Object.entries(value)) {
        if (active && k.trim()) out.push(k.trim())
      }
    }
  }
  for (const v of values) visit(v)
  return out.join(' ')
}

/**
 * Creates a pure-JS React Native {@link UIClassMap} bond with zero Tailwind or
 * NativeWind dependencies. Every token resolves through `splitForNative` into
 * concrete React Native `viewStyle` and `textStyle` objects.
 *
 * @returns A standalone native {@link UIClassMap}.
 */
export function createNativeStylesheetBond(): UIClassMap {
  const viewRegistry = new Map<string, Record<string, unknown>>()
  const textRegistry = new Map<string, Record<string, unknown>>()
  const displayRegistry = new Map<string, NativeClassSplit['display']>()

  const regView = (
    token: string,
    style: Record<string, unknown>,
    display?: NativeClassSplit['display'],
  ): string => {
    viewRegistry.set(token, style)
    if (display !== undefined) displayRegistry.set(token, display)
    return token
  }

  const regText = (token: string, style: Record<string, unknown>): string => {
    textRegistry.set(token, style)
    return token
  }

  const splitForNative = (className: string, inheritedText = ''): NativeClassSplit => {
    const viewStyle: Record<string, unknown> = {}
    const textStyle: Record<string, unknown> = {}
    const textTokens: string[] = []
    let display: NativeClassSplit['display'] = null

    for (const token of inheritedText.split(/\s+/).filter(Boolean)) {
      const ts = textRegistry.get(token)
      if (ts) {
        Object.assign(textStyle, ts)
        textTokens.push(token)
      }
    }
    for (const token of className.split(/\s+/).filter(Boolean)) {
      const vs = viewRegistry.get(token)
      if (vs) Object.assign(viewStyle, vs)
      const ts = textRegistry.get(token)
      if (ts) {
        Object.assign(textStyle, ts)
        textTokens.push(token)
      }
      const d = displayRegistry.get(token)
      if (d !== undefined) display = d
    }

    const weightRaw = textStyle.fontWeight
    const weight =
      typeof weightRaw === 'string' && /^\d+$/.test(weightRaw) ? Number(weightRaw) : null

    return {
      // No Tailwind/NativeWind classes are passed to `className` — styling is 100% pure native StyleSheet objects.
      view: '',
      text: textTokens.join(' '),
      display,
      lines: null,
      weight,
      viewStyle: Object.keys(viewStyle).length ? viewStyle : undefined,
      textStyle: Object.keys(textStyle).length ? textStyle : undefined,
    }
  }

  return createEchoClassMap({
    cn: joinTokens,
    splitForNative,
    nativeRootText: regText('rn:root-text', {
      fontSize: 16,
      lineHeight: 24,
      color: NATIVE_COLORS.foreground,
    }),
    nativeButtonText: regText('rn:btn-text', { textAlign: 'center' }),
    nativeBreakpoints: { sm: 640, md: 768, lg: 1024, xl: 1280 },
    sp: ((propOrOverrides: SpacingProperty | Record<string, number>, scale?: unknown) => {
      if (typeof propOrOverrides !== 'string') {
        const out: Record<string, string> = {}
        for (const [k, v] of Object.entries(propOrOverrides)) {
          if (k === 'p') out.padding = `${v * 4}px`
          if (k === 'pr') out.paddingRight = `${v * 4}px`
        }
        return out
      }
      const dp = toDp(scale as number | string | Measure)
      if (dp === undefined) return ''
      const propMap: Record<string, string> = {
        p: 'padding',
        px: 'paddingHorizontal',
        py: 'paddingVertical',
        pt: 'paddingTop',
        pr: 'paddingRight',
        pb: 'paddingBottom',
        pl: 'paddingLeft',
        m: 'margin',
        mx: 'marginHorizontal',
        my: 'marginVertical',
        mt: 'marginTop',
        mr: 'marginRight',
        mb: 'marginBottom',
        ml: 'marginLeft',
        ms: 'marginStart',
        me: 'marginEnd',
      }
      const rnProp = propMap[propOrOverrides]
      return rnProp ? regView(`rn:${propOrOverrides}:${String(dp)}`, { [rnProp]: dp }) : ''
    }) as UIClassMap['sp'],
    display: (value: string) => {
      if (value === 'hidden') return regView('rn:display:none', { display: 'none' }, 'none')
      if (value === 'flex' || value === 'inline-flex') {
        return regView(`rn:display:${value}`, { display: 'flex' }, value)
      }
      return regView(`rn:display:${value}`, {}, value as NativeClassSplit['display'])
    },
    flex: (opts: FlexClassOptions = {}) => {
      const style: Record<string, unknown> = { display: 'flex' }
      const dirMap: Record<string, string> = {
        row: 'row',
        col: 'column',
        'row-reverse': 'row-reverse',
        'col-reverse': 'column-reverse',
      }
      const alignMap: Record<string, string> = {
        start: 'flex-start',
        end: 'flex-end',
        center: 'center',
        baseline: 'baseline',
        stretch: 'stretch',
      }
      const justifyMap: Record<string, string> = {
        start: 'flex-start',
        end: 'flex-end',
        center: 'center',
        between: 'space-between',
        around: 'space-around',
        evenly: 'space-evenly',
      }
      if (opts.direction) style.flexDirection = dirMap[opts.direction] ?? opts.direction
      if (opts.align) style.alignItems = alignMap[opts.align] ?? opts.align
      if (opts.justify) style.justifyContent = justifyMap[opts.justify] ?? opts.justify
      if (opts.gap !== undefined) {
        style.gap = typeof opts.gap === 'number' ? opts.gap * 4 : (FLEX_GAPS[opts.gap] ?? 0)
      }
      return regView(`rn:flex:${JSON.stringify(opts)}`, style, 'flex')
    },
    gap: (scale: SpacingScale | Measure) => {
      const dp = toDp(scale)
      return dp !== undefined ? regView(`rn:gap:${String(dp)}`, { gap: dp }) : ''
    },
    w: (value: unknown) => {
      const dp = toDp(value as number | string | Measure)
      return dp !== undefined ? regView(`rn:w:${String(dp)}`, { width: dp }) : ''
    },
    h: (value: unknown) => {
      const dp = toDp(value as number | string | Measure)
      return dp !== undefined ? regView(`rn:h:${String(dp)}`, { height: dp }) : ''
    },
    bgColor: (color: unknown) => {
      const hex =
        typeof color === 'string' ? (NATIVE_COLORS[color] ?? color) : NATIVE_COLORS.surface
      return regView(`rn:bg:${hex}`, { backgroundColor: hex })
    },
    textColor: (color: unknown) => {
      const hex =
        typeof color === 'string' ? (NATIVE_COLORS[color] ?? color) : NATIVE_COLORS.foreground
      return regText(`rn:text-color:${hex}`, { color: hex })
    },
    borderWidth: (width = 1) => {
      const px = typeof width === 'number' ? width : ((toDp(width) as number) ?? 1)
      return regView(`rn:bw:${px}`, { borderWidth: px })
    },
    borderColor: (color: unknown) => {
      const hex = typeof color === 'string' ? (NATIVE_COLORS[color] ?? color) : NATIVE_COLORS.border
      return regView(`rn:bc:${hex}`, { borderColor: hex })
    },
    cornerRadius: (value: string | Measure) => {
      const r =
        typeof value === 'string' ? (NATIVE_RADII[value] ?? 0) : ((toDp(value) as number) ?? 0)
      return regView(`rn:radius:${r}`, { borderRadius: r })
    },
    roundedFull: regView('rn:radius:9999', { borderRadius: 9999 }),
    textSize: (size: string | Measure) => {
      if (typeof size === 'string' && NATIVE_TEXT_SIZES[size]) {
        const [fontSize, lineHeight] = NATIVE_TEXT_SIZES[size]
        return regText(`rn:fs:${size}`, { fontSize, lineHeight })
      }
      const px = toDp(size)
      return typeof px === 'number' ? regText(`rn:fs:${px}`, { fontSize: px }) : ''
    },
    fontWeight: (weight: string | number) => {
      const w = typeof weight === 'number' ? String(weight) : (NATIVE_FONT_WEIGHTS[weight] ?? '400')
      return regText(`rn:fw:${w}`, { fontWeight: w })
    },
    textAlign: (value: string) => regText(`rn:ta:${value}`, { textAlign: value }),
    opacity: (percent: number) => regView(`rn:op:${percent}`, { opacity: percent / 100 }),
    surface: joinTokens(
      regView('rn:surface', { backgroundColor: NATIVE_COLORS.surface }),
      regText('rn:surface-text', { color: NATIVE_COLORS.foreground }),
    ),
    stack: (scale: SpacingScale) =>
      regView(
        `rn:stack:${scale}`,
        { display: 'flex', flexDirection: 'column', gap: scale * 4 },
        'flex',
      ),
    minW: (value: unknown) => {
      const dp = toDp(value as number | string | Measure)
      return dp !== undefined ? regView(`rn:min-w:${String(dp)}`, { minWidth: dp }) : ''
    },
    minH: (value: unknown) => {
      const dp = toDp(value as number | string | Measure)
      return dp !== undefined ? regView(`rn:min-h:${String(dp)}`, { minHeight: dp }) : ''
    },
    maxW: (value: unknown) => {
      const dp = toDp(value as number | string | Measure)
      return dp !== undefined ? regView(`rn:max-w:${String(dp)}`, { maxWidth: dp }) : ''
    },
    maxH: (value: unknown) => {
      const dp = toDp(value as number | string | Measure)
      return dp !== undefined ? regView(`rn:max-h:${String(dp)}`, { maxHeight: dp }) : ''
    },
    overflow: (value: string) =>
      regView(`rn:overflow:${value}`, { overflow: value === 'hidden' ? 'hidden' : 'visible' }),
    position: (value: string) =>
      regView(`rn:pos:${value}`, { position: value === 'absolute' ? 'absolute' : 'relative' }),
    zIndex: (value: number) => regView(`rn:z:${value}`, { zIndex: value }),
    flex1: regView('rn:flex-1', { flex: 1 }),
    shrink0: regView('rn:shrink-0', { flexShrink: 0 }),
    flexGrow: (value = 1) => regView(`rn:flex-grow:${value}`, { flexGrow: value }),
    card: () =>
      joinTokens(
        regView('rn:card', {
          backgroundColor: NATIVE_COLORS.surface,
          borderWidth: 1,
          borderColor: NATIVE_COLORS.border,
          borderRadius: 8,
        }),
        regText('rn:card-text', { color: NATIVE_COLORS.foreground }),
      ),
    cardHeader: regView(
      'rn:card-header',
      { display: 'flex', flexDirection: 'column', gap: 6, padding: 24 },
      'flex',
    ),
    cardTitle: regText('rn:card-title', { fontSize: 18, lineHeight: 18, fontWeight: '600' }),
    cardDescription: regText('rn:card-desc', {
      fontSize: 14,
      lineHeight: 20,
      color: NATIVE_COLORS['foreground-muted'],
    }),
    cardContent: regView('rn:card-content', { padding: 24, paddingTop: 0 }),
    cardFooter: regView(
      'rn:card-footer',
      { display: 'flex', flexDirection: 'row', alignItems: 'center', padding: 24, paddingTop: 0 },
      'flex',
    ),
    button: (opts = {}) => {
      const color = opts.color ?? 'primary'
      const bg = NATIVE_COLORS[color] ?? NATIVE_COLORS.primary
      const fg = NATIVE_COLORS[`on-${color}`] ?? NATIVE_COLORS.white
      return joinTokens(
        regView(
          `rn:btn-${color}`,
          {
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            paddingHorizontal: 12,
            height: 36,
            borderRadius: 6,
            backgroundColor: bg,
          },
          'flex',
        ),
        regText(`rn:btn-text-${color}`, { color: fg, fontSize: 15, fontWeight: '500' }),
      )
    },
    badge: (opts = {}) => {
      const variant = opts.variant ?? 'primary'
      const bg = NATIVE_COLORS[variant] ?? NATIVE_COLORS.primary
      return joinTokens(
        regView(
          `rn:badge-${variant}`,
          {
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'center',
            paddingHorizontal: 10,
            paddingVertical: 2,
            borderRadius: 9999,
            backgroundColor: bg,
          },
          'flex',
        ),
        regText(`rn:badge-text-${variant}`, {
          color: NATIVE_COLORS.white,
          fontSize: 12,
          fontWeight: '600',
        }),
      )
    },
  })
}
