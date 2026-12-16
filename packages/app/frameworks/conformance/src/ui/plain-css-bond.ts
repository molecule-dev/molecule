/**
 * A second web {@link StyleBond} with zero Tailwind dependency: every ClassMap
 * primitive and component helper emits semantic `mol-*` CSS class names, and
 * {@link plainCssStyleBond.loadStylesheet} compiles pure standard CSS rules
 * matching the molecule design tokens (spacing, typography, colours, radii,
 * layout, conditions, and core components) without importing Tailwind.
 *
 * Used by the conformance suite to prove that Molecule apps and UI components
 * swap styling engines cleanly with identical DOM semantics and rendered pixels.
 *
 * @module
 */

import {
  type AlertClassOptions,
  type BadgeClassOptions,
  type ButtonClassOptions,
  type CardClassOptions,
  type ClassMapValue,
  createEchoClassMap,
  type FieldLabelInsideClassOptions,
  type FlexClassOptions,
  type GridClassOptions,
  type InputClassOptions,
  type Measure,
  type SelectClassOptions,
  type SeparatorClassOptions,
  type SpacingProperty,
  type SpacingScale,
  type StyleCondition,
  type TextareaClassOptions,
  type UIClassMap,
} from '@molecule/app-ui'

import type { StyleBond } from './style-bond.js'

/** Core molecule theme colour values (matching `@molecule/app-ui-tailwind/theme.css` defaults). */
const THEME_COLORS: Readonly<Record<string, string>> = {
  primary: '#4070e0',
  'primary-hover': '#3660c4',
  'on-primary': '#ffffff',
  secondary: '#808080',
  'on-secondary': '#ffffff',
  background: '#f6f6f6',
  surface: '#ffffff',
  'surface-secondary': '#f8f8f8',
  'surface-container': '#f3f4f6',
  'on-surface': '#333333',
  'on-surface-variant': '#686868',
  foreground: '#333333',
  'foreground-secondary': '#686868',
  'foreground-tertiary': '#555555',
  'foreground-inverse': '#ffffff',
  'foreground-muted': '#686868',
  border: '#e0e0e0',
  outline: '#e0e0e0',
  error: '#d02000',
  'error-light': '#fee2e2',
  'on-error': '#ffffff',
  success: '#309000',
  'success-light': '#dcfce7',
  'on-success': '#ffffff',
  warning: '#e0e040',
  'warning-light': '#fef3c7',
  'on-warning': '#ffffff',
  info: '#17a2b8',
  'info-light': '#cffafe',
  'on-info': '#ffffff',
  'primary-text': 'color-mix(in srgb, #4070e0 45%, #333333)',
  'secondary-text': 'color-mix(in srgb, #808080 45%, #333333)',
  'success-text': 'color-mix(in srgb, #309000 45%, #333333)',
  'warning-text': 'color-mix(in srgb, #e0e040 34%, #333333)',
  'error-text': 'color-mix(in srgb, #d02000 45%, #333333)',
  white: '#ffffff',
  black: '#000000',
  transparent: 'transparent',
  current: 'currentColor',
}

/** Named text sizes (`font-size` and `line-height` matching Tailwind's default type scale). */
const TEXT_SIZES: Readonly<Record<string, readonly [string, string]>> = {
  xs: ['0.75rem', '1rem'],
  sm: ['0.875rem', '1.25rem'],
  base: ['1rem', '1.5rem'],
  lg: ['1.125rem', '1.75rem'],
  xl: ['1.25rem', '1.75rem'],
  '2xl': ['1.5rem', '2rem'],
  '3xl': ['1.875rem', '2.25rem'],
  '4xl': ['2.25rem', '2.5rem'],
}

/** Named font weights. */
const FONT_WEIGHTS: Readonly<Record<string, string>> = {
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

/** Named corner radii. */
const RADII: Readonly<Record<string, string>> = {
  none: '0px',
  sm: '0.125rem',
  default: '0.25rem',
  md: '0.375rem',
  lg: '0.5rem',
  xl: '0.75rem',
  '2xl': '1rem',
  '3xl': '1.5rem',
  full: '9999px',
}

/** Named flex gaps (`cm.flex({ gap })`). */
const FLEX_GAPS: Readonly<Record<string, number>> = {
  none: 0,
  xs: 1,
  sm: 2,
  md: 4,
  lg: 6,
  xl: 8,
}

/** Breakpoint minimum widths in rem. */
const BREAKPOINTS: Readonly<Record<string, string>> = {
  sm: '40rem',
  md: '48rem',
  lg: '64rem',
  xl: '80rem',
}

/** Escapes a CSS class name for use in a selector. */
const escapeCss = (name: string): string => name.replace(/([^a-zA-Z0-9_-])/g, '\\$1')

/** Resolves a spacing step to rem (4px per step, matching the web 16px root). */
const stepToCss = (step: number): string => (step === 0 ? '0px' : `${step * 0.25}rem`)

/** Resolves a {@link Measure} or spacing step to CSS length. */
const lengthToCss = (value: number | string | Measure): string => {
  if (typeof value === 'number') return stepToCss(value)
  if (typeof value === 'string') {
    if (value === 'full') return '100%'
    if (value === 'screen') return '100vh'
    if (value === 'auto') return 'auto'
    return value
  }
  if ('px' in value) return `${value.px}px`
  if ('rem' in value) return `${value.rem}rem`
  if ('em' in value) return `${value.em}em`
  return '0px'
}

/** Resolves a colour argument (theme role, CSS variable, hex) to a CSS colour expression. */
const colorToCss = (color: unknown, alpha?: number): string => {
  let base: string
  if (typeof color === 'string') {
    base = THEME_COLORS[color] ? `var(--color-${color}, ${THEME_COLORS[color]})` : color
  } else if (typeof color === 'object' && color !== null && 'var' in color) {
    const v = color as { var: string; fallback?: string }
    base = v.fallback ? `var(${v.var}, ${colorToCss(v.fallback)})` : `var(${v.var})`
  } else {
    base = 'currentColor'
  }
  if (alpha !== undefined && alpha >= 0 && alpha < 100) {
    return `color-mix(in oklab, ${base} ${alpha}%, transparent)`
  }
  return base
}

/** Sanitizes a dynamic value into a safe `mol-*` token fragment. */
const slug = (value: string): string =>
  value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `_${ch.charCodeAt(0).toString(16)}_`)

/** Flattens {@link ClassMapValue} arguments into a single space-separated class string. */
function joinClasses(...values: ClassMapValue[]): string {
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
 * Creates a self-contained, zero-Tailwind web {@link StyleBond}.
 *
 * Every emitted class is registered with its exact standard CSS declarations so
 * `loadStylesheet()` emits only the rules used, with zero Tailwind classes or
 * PostCSS plugins anywhere in the pipeline.
 *
 * @returns A plain-CSS {@link StyleBond}.
 */
export function createPlainCssBond(): StyleBond {
  /** Maps each emitted `mol-*` class name to the standard CSS rule(s) it requires. */
  const rules = new Map<string, string>()

  const define = (name: string, declarations: string, condition?: StyleCondition): string => {
    const condParts: string[] = []
    let pseudo = ''
    let mediaStart = ''
    let mediaEnd = ''
    let important = false
    if (condition) {
      if (condition.from) {
        const min =
          typeof condition.from === 'string'
            ? BREAKPOINTS[condition.from]
            : `${condition.from.px}px`
        condParts.push(`from-${slug(String(min))}`)
        mediaStart += `@media (min-width: ${min}) { `
        mediaEnd += ' }'
      }
      if (condition.on) {
        const states = Array.isArray(condition.on) ? condition.on : [condition.on]
        for (const s of states) {
          condParts.push(String(s))
          pseudo += `:${String(s)}`
        }
      }
      if (condition.important) {
        condParts.push('imp')
        important = true
      }
    }
    const fullName = condParts.length ? `mol-${condParts.join('-')}--${name}` : `mol-${name}`
    if (!rules.has(fullName)) {
      const body = important
        ? declarations
            .split(';')
            .map((d) => d.trim())
            .filter(Boolean)
            .map((d) => `${d} !important`)
            .join('; ')
        : declarations
      rules.set(fullName, `${mediaStart}.${escapeCss(fullName)}${pseudo} { ${body}; }${mediaEnd}`)
    }
    return fullName
  }

  /** Defines a spacing class (`p`, `px`, `py`, `pt`, `pr`, `pb`, `pl`, `m`, ...). */
  const spClass = (
    prop: SpacingProperty,
    scale: SpacingScale | number | Measure | 'auto' | { safeArea: string },
    condition?: StyleCondition,
  ): string => {
    const val =
      typeof scale === 'object' && 'safeArea' in scale
        ? `env(safe-area-inset-${scale.safeArea})`
        : lengthToCss(scale as number | string | Measure)
    const kind = prop.startsWith('p') ? 'padding' : 'margin'
    const dir = prop.slice(1)
    const decl =
      dir === ''
        ? `${kind}: ${val}`
        : dir === 'x'
          ? `${kind}-left: ${val}; ${kind}-right: ${val}`
          : dir === 'y'
            ? `${kind}-top: ${val}; ${kind}-bottom: ${val}`
            : dir === 't'
              ? `${kind}-top: ${val}`
              : dir === 'r'
                ? `${kind}-right: ${val}`
                : dir === 'b'
                  ? `${kind}-bottom: ${val}`
                  : dir === 'l'
                    ? `${kind}-left: ${val}`
                    : dir === 's'
                      ? `${kind}-inline-start: ${val}`
                      : `${kind}-inline-end: ${val}`
    return define(`${prop}-${slug(val)}`, decl, condition)
  }

  const buildPrimitives = (condition?: StyleCondition): Partial<UIClassMap> => ({
    when: (next: StyleCondition) =>
      makeMap({
        ...condition,
        ...next,
        important: Boolean(condition?.important || next.important),
      }),
    sp: ((propOrOverrides: SpacingProperty | Record<string, number>, scale?: unknown) => {
      if (typeof propOrOverrides !== 'string') {
        const style: Record<string, string> = {}
        for (const [k, v] of Object.entries(propOrOverrides)) {
          if (v === undefined) continue
          const val = stepToCss(v)
          if (k === 'p') style.padding = val
          else if (k === 'pr') style.paddingRight = val
          else if (k === 'pl') style.paddingLeft = val
          else if (k === 'pt') style.paddingTop = val
          else if (k === 'pb') style.paddingBottom = val
        }
        return style
      }
      return spClass(
        propOrOverrides,
        scale as SpacingScale | number | Measure | 'auto' | { safeArea: string },
        condition,
      )
    }) as UIClassMap['sp'],
    stack: (scale: SpacingScale) =>
      joinClasses(
        define('display-flex', 'display: flex', condition),
        define('direction-col', 'flex-direction: column', condition),
        define(`spacing-gap-${slug(stepToCss(scale))}`, `gap: ${stepToCss(scale)}`, condition),
      ),
    display: (value: string) =>
      define(`display-${value}`, `display: ${value === 'hidden' ? 'none' : value}`, condition),
    displayBlock: define('display-block', 'display: block', condition),
    displayInlineBlock: define('display-inline-block', 'display: inline-block', condition),
    flexDirection: (value: string) => {
      const map: Record<string, string> = {
        row: 'row',
        col: 'column',
        'row-reverse': 'row-reverse',
        'col-reverse': 'column-reverse',
      }
      return define(`direction-${value}`, `flex-direction: ${map[value] ?? value}`, condition)
    },
    alignItems: (value: string) => {
      const map: Record<string, string> = {
        start: 'flex-start',
        end: 'flex-end',
        center: 'center',
        baseline: 'baseline',
        stretch: 'stretch',
      }
      return define(`align-${value}`, `align-items: ${map[value] ?? value}`, condition)
    },
    justifyContent: (value: string) => {
      const map: Record<string, string> = {
        start: 'flex-start',
        end: 'flex-end',
        center: 'center',
        between: 'space-between',
        around: 'space-around',
        evenly: 'space-evenly',
      }
      return define(`justify-${value}`, `justify-content: ${map[value] ?? value}`, condition)
    },
    gap: (scale: SpacingScale | Measure) => {
      const val = lengthToCss(scale)
      return define(`spacing-gap-${slug(val)}`, `gap: ${val}`, condition)
    },
    w: (value: unknown) => {
      const val = lengthToCss(value as number | string | Measure)
      return define(`size-w-${slug(val)}`, `width: ${val}`, condition)
    },
    h: (value: unknown) => {
      const val = lengthToCss(value as number | string | Measure)
      return define(`size-h-${slug(val)}`, `height: ${val}`, condition)
    },
    bgColor: (color: unknown, alpha?: number) => {
      const val = colorToCss(color, alpha)
      return define(`paint-${slug(val)}`, `background-color: ${val}`, condition)
    },
    textColor: (color: unknown, alpha?: number) => {
      const val = colorToCss(color, alpha)
      return define(`ink-${slug(val)}`, `color: ${val}`, condition)
    },
    borderColor: (color: unknown, _side?: unknown, alpha?: number) => {
      const val = colorToCss(color, alpha)
      return define(`stroke-${slug(val)}`, `border-color: ${val}`, condition)
    },
    borderWidth: (width?: number | Measure) => {
      const val =
        width === undefined ? '1px' : typeof width === 'number' ? `${width}px` : lengthToCss(width)
      return define(`stroke-w-${slug(val)}`, `border-width: ${val}; border-style: solid`, condition)
    },
    cornerRadius: (value: string | Measure) => {
      const val = typeof value === 'string' ? (RADII[value] ?? value) : lengthToCss(value)
      return define(`radius-${slug(val)}`, `border-radius: ${val}`, condition)
    },
    roundedFull: define('radius-full', 'border-radius: 9999px', condition),
    textSize: (size: string | Measure) => {
      if (typeof size === 'string' && TEXT_SIZES[size]) {
        const [fs, lh] = TEXT_SIZES[size]
        return define(`type-size-${size}`, `font-size: ${fs}; line-height: ${lh}`, condition)
      }
      const fs = lengthToCss(size)
      return define(`type-size-${slug(fs)}`, `font-size: ${fs}`, condition)
    },
    fontWeight: (weight: string | number) => {
      const w = typeof weight === 'number' ? String(weight) : (FONT_WEIGHTS[weight] ?? weight)
      return define(`type-weight-${w}`, `font-weight: ${w}`, condition)
    },
    textAlign: (value: string) => define(`type-align-${value}`, `text-align: ${value}`, condition),
    opacity: (percent: number) =>
      define(`alpha-${percent}`, `opacity: ${percent / 100}`, condition),
    overflow: (value: string, axis?: 'x' | 'y') => {
      const prop = axis ? `overflow-${axis}` : 'overflow'
      return define(`scroll-${prop}-${value}`, `${prop}: ${value}`, condition)
    },
    hideScrollbar: (() => {
      const name = define('no-scrollbar', 'scrollbar-width: none', condition)
      if (!rules.has(`${name}::webkit`)) {
        rules.set(`${name}::webkit`, `.${escapeCss(name)}::-webkit-scrollbar { display: none; }`)
      }
      return name
    })(),
    enter: () => define('anim-enter', 'animation: mol-enter 150ms ease-out', condition),
    exit: () => define('anim-exit', 'animation: mol-exit 150ms ease-in forwards', condition),
    cursor: (value: string) => define(`pointer-${value}`, `cursor: ${value}`, condition),
    cursorPointer: define('pointer-hand', 'cursor: pointer', condition),
    position: (value: string) => define(`pos-${value}`, `position: ${value}`, condition),
    flexShrink: (value = 1) => define(`flex-shrink-${value}`, `flex-shrink: ${value}`, condition),
    shrink0: define('flex-shrink-zero', 'flex-shrink: 0', condition),
    mxAuto: define('center-x', 'margin-left: auto; margin-right: auto', condition),
  })

  const makeMap = (condition?: StyleCondition): UIClassMap => {
    const prims = buildPrimitives(condition)
    return createEchoClassMap({
      cn: joinClasses,
      ...prims,
      surface: define(
        'surface',
        `background-color: ${colorToCss('surface')}; color: ${colorToCss('foreground')}`,
      ),
      surfaceSecondary: define(
        'surface-secondary',
        `background-color: ${colorToCss('surface-secondary')}; color: ${colorToCss('foreground')}`,
      ),
      borderAll: define(
        'border-all',
        `border-width: 1px; border-style: solid; border-color: ${colorToCss('border')}`,
      ),
      textPrimary: define('ink-primary', `color: ${colorToCss('primary')}`),
      textMuted: define('ink-muted', `color: ${colorToCss('foreground-muted')}`),
      flex: (opts: FlexClassOptions = {}) => {
        const classes = [define('display-flex', 'display: flex')]
        if (opts.direction) classes.push(prims.flexDirection!(opts.direction as never))
        if (opts.align) classes.push(prims.alignItems!(opts.align as never))
        if (opts.justify) classes.push(prims.justifyContent!(opts.justify as never))
        if (opts.gap !== undefined) {
          const step = typeof opts.gap === 'number' ? opts.gap : (FLEX_GAPS[opts.gap] ?? 0)
          classes.push(prims.gap!(step as SpacingScale))
        }
        return joinClasses(...classes)
      },
      grid: (opts: GridClassOptions = {}) => {
        const cols = typeof opts.cols === 'number' ? opts.cols : 1
        const classes = [
          define('display-grid', 'display: grid'),
          define(`layout-cols-${cols}`, `grid-template-columns: repeat(${cols}, minmax(0, 1fr))`),
        ]
        if (opts.gap !== undefined) {
          const step = typeof opts.gap === 'number' ? opts.gap : (FLEX_GAPS[opts.gap] ?? 0)
          classes.push(prims.gap!(step as SpacingScale))
        }
        return joinClasses(...classes)
      },
      button: (opts: ButtonClassOptions = {}) => {
        const variant = opts.variant ?? 'solid'
        const color = opts.color ?? 'primary'
        const size = opts.size ?? 'md'
        const sizeDecl =
          size === 'xs'
            ? 'height: 22px; padding-left: 0.5rem; padding-right: 0.5rem; font-size: 12px; line-height: 1.5'
            : size === 'sm'
              ? 'height: 26px; padding-left: 0.625rem; padding-right: 0.625rem; font-size: 15px; line-height: 1.5'
              : size === 'lg'
                ? 'height: 36px; padding-left: 1rem; padding-right: 1rem; font-size: 16px; line-height: 1.5'
                : 'height: 30px; padding-left: 0.625rem; padding-right: 0.625rem; font-size: 15px; line-height: 1.5'
        const look =
          variant === 'ghost' || variant === 'link'
            ? `background-color: transparent; color: ${colorToCss(`${color}-text`)}; border: 1px solid transparent`
            : `background-color: ${colorToCss(color, 25)}; color: ${colorToCss(`${color}-text`)}; border: 1px solid ${colorToCss(color, 50)}`
        return joinClasses(
          define(
            'btn-base',
            'display: inline-flex; align-items: center; justify-content: center; gap: 0.25rem; border-radius: 3px; font-weight: 400; cursor: pointer',
          ),
          define(`btn-size-${size}`, sizeDecl),
          define(`btn-${variant}-${color}`, look),
        )
      },
      badge: (opts: BadgeClassOptions = {}) => {
        const variant = opts.variant ?? 'primary'
        return define(
          `badge-${variant}`,
          `display: inline-flex; align-items: center; padding: 0.125rem 0.625rem; font-size: 0.75rem; line-height: 1rem; font-weight: 600; border-radius: calc(infinity * 1px); border: 1px solid transparent; background-color: ${colorToCss(variant)}; color: ${colorToCss('white')}`,
        )
      },
      card: (opts: CardClassOptions = {}) => {
        const variant = opts.variant ?? 'default'
        const look =
          variant === 'elevated'
            ? `border: 1px solid transparent; box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)`
            : variant === 'ghost'
              ? `border: 1px solid transparent`
              : `border: 1px solid ${colorToCss('border')}; box-shadow: 0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)`
        return define(
          `card-${variant}`,
          `background-color: ${colorToCss('surface')}; color: ${colorToCss('foreground')}; border-radius: 0.5rem; ${look}`,
        )
      },
      cardPadding: (size = 'md') => {
        const pad =
          size === 'none' ? '0px' : size === 'sm' ? '0.75rem' : size === 'lg' ? '1.5rem' : '1rem'
        return define(`card-pad-${size}`, `padding: ${pad}`)
      },
      cardHeader: define(
        'card-header',
        'display: flex; flex-direction: column; row-gap: 0.375rem; padding: 1.5rem',
      ),
      cardTitle: define(
        'card-title',
        'font-size: 1.125rem; line-height: 1; font-weight: 600; letter-spacing: -0.025em',
      ),
      cardDescription: define(
        'card-description',
        `font-size: 0.875rem; line-height: 1.25rem; color: ${colorToCss('foreground-secondary')}`,
      ),
      cardContent: define('card-content', 'padding: 1.5rem; padding-top: 0'),
      cardFooter: define(
        'card-footer',
        'display: flex; align-items: center; padding: 1.5rem; padding-top: 0',
      ),
      alert: (opts: AlertClassOptions = {}) => {
        const variant = opts.variant ?? 'info'
        const bgKey = variant === 'default' ? 'surface' : `${variant}-light`
        const fgKey = variant === 'default' ? 'foreground' : variant
        const borderDecl = variant === 'default' ? colorToCss('border') : colorToCss(variant, 20)
        return define(
          `alert-${variant}`,
          `position: relative; width: 100%; border-radius: 0.5rem; border: 1px solid ${borderDecl}; padding: 1rem; background-color: ${colorToCss(bgKey)}; color: ${colorToCss(fgKey)}`,
        )
      },
      alertIconWrapper: define('alert-icon-wrap', 'flex-shrink: 0'),
      alertContent: define('alert-content', 'flex: 1 1 0%'),
      alertTitle: define(
        'alert-title',
        'margin-bottom: 0.25rem; font-weight: 500; line-height: 1; letter-spacing: -0.025em',
      ),
      alertDescription: define('alert-description', 'font-size: 0.875rem; line-height: 1.25rem'),
      iconXs: define('icon-xs', 'height: 0.75rem; width: 0.75rem'),
      iconSm: define('icon-sm', 'height: 1rem; width: 1rem'),
      iconMd: define('icon-md', 'height: 1.25rem; width: 1.25rem'),
      flex1: define('flex-one', 'flex: 1 1 0%'),
      separator: (opts: SeparatorClassOptions = {}) => {
        const orientation = opts.orientation ?? 'horizontal'
        return orientation === 'vertical'
          ? define(
              'sep-vertical',
              `flex-shrink: 0; background-color: ${colorToCss('border')}; width: 1px; height: 100%`,
            )
          : define(
              'sep-horizontal',
              `flex-shrink: 0; background-color: ${colorToCss('border')}; height: 1px; width: 100%`,
            )
      },
      label: () => define('field-label', 'font-size: 0.875rem; font-weight: 500; line-height: 1'),
      fieldLabelInside: (opts: FieldLabelInsideClassOptions = {}) => {
        const size =
          opts.size === 'xs' || opts.size === 'sm'
            ? 'sm'
            : opts.size === 'lg' || opts.size === 'xl'
              ? 'lg'
              : 'md'
        const sizeDecl =
          size === 'sm'
            ? 'padding: 3px 6px 1px; font-size: 10px'
            : size === 'lg'
              ? 'padding: 5px 6px 1px; font-size: 11px'
              : 'padding: 4px 6px 1px; font-size: 11px'
        const colorDecl = opts.error
          ? `color: ${colorToCss('error')}`
          : `color: ${colorToCss('foreground-secondary')}`
        return joinClasses(
          define(
            'field-label-inside',
            'position: absolute; top: 1px; left: 1px; right: 1px; font-weight: 500; line-height: 1; letter-spacing: 0.04em; text-transform: uppercase; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; pointer-events: none',
          ),
          define(`field-label-inside-${size}`, sizeDecl),
          define(`field-label-inside-${opts.error ? 'error' : 'default'}`, colorDecl),
        )
      },
      inputAdornmentLabeled: define('input-adornment-labeled', 'padding-top: 14px'),
      formError: define(
        'form-error',
        `font-size: 0.875rem; line-height: 1.25rem; color: ${colorToCss('error')}; margin-top: 0.25rem`,
      ),
      formHint: define(
        'form-hint',
        `font-size: 0.875rem; line-height: 1.25rem; color: ${colorToCss('foreground-secondary')}; margin-top: 0.25rem`,
      ),
      input: (opts: InputClassOptions = {}) => {
        const size =
          opts.size === 'xs' || opts.size === 'sm'
            ? 'sm'
            : opts.size === 'lg' || opts.size === 'xl'
              ? 'lg'
              : 'md'
        const align = opts.align ?? 'left'
        const labeled = Boolean(opts.hasLabel)
        const sizeDecl =
          size === 'sm'
            ? `height: 40px; font-size: 14px; line-height: 19px; padding: ${labeled ? '16px 6px 3px' : '10px 6px 9px'}`
            : size === 'lg'
              ? `height: 55px; font-size: 18px; line-height: 26px; padding: ${labeled ? '22px 6px 5px' : '14px 6px 13px'}`
              : `height: 45px; font-size: 16px; line-height: 22px; padding: ${labeled ? '18px 6px 3px' : '11px 6px 10px'}`
        const borderBottom = opts.error ? colorToCss('error') : 'rgba(170,170,170,0.33)'
        return joinClasses(
          define(
            'field-input',
            `display: block; width: 100%; border: 1px solid transparent; background-color: transparent; border-radius: 1px; color: ${colorToCss('foreground')}`,
          ),
          define(`field-input-size-${size}${labeled ? '-labeled' : ''}`, sizeDecl),
          define(`field-input-align-${align}`, `text-align: ${align}`),
          define(
            `field-input-state-${opts.error ? 'error' : 'default'}`,
            `border-bottom-color: ${borderBottom}`,
          ),
        )
      },
      select: (opts: SelectClassOptions = {}) => {
        const size =
          opts.size === 'xs' || opts.size === 'sm'
            ? 'sm'
            : opts.size === 'lg' || opts.size === 'xl'
              ? 'lg'
              : 'md'
        const align = opts.align ?? 'left'
        const labeled = Boolean(opts.hasLabel) && !opts.multiple
        const sizeDecl = opts.multiple
          ? `height: auto; font-size: ${size === 'sm' ? '14px' : size === 'lg' ? '18px' : '16px'}; line-height: ${size === 'sm' ? '19px' : size === 'lg' ? '26px' : '22px'}; padding: 6px`
          : size === 'sm'
            ? `height: 40px; font-size: 14px; line-height: 19px; padding: ${labeled ? '16px 6px 3px' : '10px 6px 9px'}`
            : size === 'lg'
              ? `height: 55px; font-size: 18px; line-height: 26px; padding: ${labeled ? '22px 6px 5px' : '14px 6px 13px'}`
              : `height: 45px; font-size: 16px; line-height: 22px; padding: ${labeled ? '18px 6px 3px' : '11px 6px 10px'}`
        const borderBottom = opts.error ? colorToCss('error') : 'rgba(170,170,170,0.33)'
        return joinClasses(
          define(
            'field-select',
            `display: block; width: 100%; appearance: none; border: 1px solid transparent; background-color: transparent; border-radius: 1px; color: ${colorToCss('foreground')}`,
          ),
          define(
            `field-select-size-${size}${opts.multiple ? '-multi' : labeled ? '-labeled' : ''}`,
            sizeDecl,
          ),
          define(`field-select-align-${align}`, `text-align: ${align}`),
          define(
            `field-select-state-${opts.error ? 'error' : 'default'}`,
            `border-bottom-color: ${borderBottom}`,
          ),
        )
      },
      textarea: (opts: TextareaClassOptions = {}) => {
        const size =
          opts.size === 'xs' || opts.size === 'sm'
            ? 'sm'
            : opts.size === 'lg' || opts.size === 'xl'
              ? 'lg'
              : 'md'
        const align = opts.align ?? 'left'
        const labeled = Boolean(opts.hasLabel)
        const sizeDecl =
          size === 'sm'
            ? `font-size: 14px; line-height: 19px; padding: ${labeled ? '16px 6px 6px' : '6px'}`
            : size === 'lg'
              ? `font-size: 18px; line-height: 26px; padding: ${labeled ? '22px 6px 8px' : '8px 6px'}`
              : `font-size: 16px; line-height: 22px; padding: ${labeled ? '18px 6px 6px' : '6px'}`
        const borderBottom = opts.error ? colorToCss('error') : 'rgba(170,170,170,0.33)'
        return joinClasses(
          define(
            'field-textarea',
            `display: block; width: 100%; min-height: 80px; border: 1px solid transparent; background-color: transparent; border-radius: 1px; color: ${colorToCss('foreground')}`,
          ),
          define(`field-textarea-size-${size}${labeled ? '-labeled' : ''}`, sizeDecl),
          define(`field-textarea-align-${align}`, `text-align: ${align}`),
          define(
            `field-textarea-state-${opts.error ? 'error' : 'default'}`,
            `border-bottom-color: ${borderBottom}`,
          ),
        )
      },
      srOnly: define(
        'visually-hidden',
        'position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border-width: 0',
      ),
    })
  }

  const classMap = makeMap()

  const baseReset = [
    '*, *::before, *::after { box-sizing: border-box; border: 0 solid; }',
    ':root {',
    ...Object.entries(THEME_COLORS).map(([k, v]) => `  --color-${k}: ${v};`),
    '}',
    'html, body, #root { height: 100%; line-height: 1.5; background-color: var(--color-background); color: var(--color-foreground); font-family: var(--mol-font-sans, system-ui, sans-serif); margin: 0 auto; padding: 0; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }',
    'h1, h2, h3, h4, h5, h6, p { margin: 0; font-size: inherit; font-weight: inherit; }',
    'img, svg, video, canvas { display: block; vertical-align: middle; }',
    'button { font: inherit; font-feature-settings: inherit; font-variation-settings: inherit; letter-spacing: inherit; color: inherit; background-color: transparent; margin: 0; padding: 0; }',
  ].join('\n')

  return {
    name: 'plain-css',
    classMap,
    loadStylesheet: async () => (candidates: readonly string[]) => {
      const active = new Set(candidates)
      const emitted = [baseReset]
      for (const [name, rule] of rules) {
        const baseName = name.includes('::') ? name.slice(0, name.indexOf('::')) : name
        if (active.has(baseName)) emitted.push(rule)
      }
      return emitted.join('\n')
    },
  }
}

/** Shared singleton plain-CSS style bond with zero Tailwind dependency. */
export const plainCssStyleBond: StyleBond = createPlainCssBond()
