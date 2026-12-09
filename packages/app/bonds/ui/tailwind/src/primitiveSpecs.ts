/**
 * How each style primitive of the Tailwind class map is written into a class and read back
 * from one: one table, the only place that knows a utility's spelling.
 *
 * @remarks
 * `emitPrimitive` turns typed values into a class; `parsePrimitive` turns a class back into
 * the call that emits it. Tools that move class text into ClassMap calls (the migration
 * rewrite, the lint message, the build step that tells Tailwind which classes an app uses)
 * all go through this table, so they can never disagree with what the class map returns.
 *
 * @module
 */

import type {
  ElementState,
  Fraction,
  PaletteColor,
  ResponsiveBreakpoint,
  SpacingProperty,
  SpacingScale,
  StyleCondition,
  ThemeColor,
  UIClassMapPrimitives,
} from '@molecule/app-ui'

/** The steps of the spacing scale, as Tailwind writes them. */
export const SPACING_STEP_NAMES = [
  '0',
  '0.5',
  '1',
  '1.5',
  '2',
  '2.5',
  '3',
  '3.5',
  '4',
  '4.5',
  '5',
  '5.5',
  '6',
  '6.5',
  '7',
  '7.5',
  '8',
  '8.5',
  '9',
  '9.5',
  '10',
  '10.5',
  '11',
  '11.5',
  '12',
  '14',
  '16',
  '20',
  '24',
  '28',
  '32',
  '36',
  '40',
  '44',
  '48',
  '52',
  '56',
  '60',
  '64',
  '72',
  '80',
  '96',
] as const satisfies readonly `${SpacingScale}`[]
/** The steps of the spacing scale, as Tailwind writes them. */
export const SPACING_STEPS = new Set<string>(SPACING_STEP_NAMES)

/** The fractions of a parent's size a length may be. */
export const FRACTION_NAMES = [
  '1/2',
  '1/3',
  '2/3',
  '1/4',
  '3/4',
  '1/5',
  '2/5',
  '3/5',
  '4/5',
  '1/6',
  '5/6',
  '1/8',
  '3/8',
  '5/8',
  '7/8',
  '1/12',
  '5/12',
  '7/12',
  '11/12',
] as const satisfies readonly Fraction[]
/** The fractions, to look a name up in. */
export const FRACTIONS = new Set<string>(FRACTION_NAMES)

/** The theme colour roles of `theme.css`, with the five colours that are the same in any theme. */
export const THEME_COLORS = [
  'white',
  'black',
  'transparent',
  'current',
  'inherit',
  'background',
  'background-secondary',
  'background-tertiary',
  'border',
  'border-focus',
  'border-secondary',
  'error',
  'error-active',
  'error-container',
  'error-hover',
  'error-light',
  'error-text',
  'foreground',
  'foreground-inverse',
  'foreground-secondary',
  'foreground-tertiary',
  'info',
  'info-container',
  'info-light',
  'input-background',
  'inverse-on-surface',
  'inverse-primary',
  'inverse-surface',
  'on-background',
  'on-error',
  'on-error-container',
  'on-info-container',
  'on-primary',
  'on-primary-container',
  'on-primary-fixed',
  'on-primary-fixed-variant',
  'on-secondary',
  'on-secondary-container',
  'on-secondary-fixed',
  'on-secondary-fixed-variant',
  'on-success-container',
  'on-surface',
  'on-surface-variant',
  'on-tertiary',
  'on-tertiary-container',
  'on-tertiary-fixed',
  'on-tertiary-fixed-variant',
  'on-warning-container',
  'outline',
  'outline-variant',
  'overlay',
  'primary',
  'primary-active',
  'primary-container',
  'primary-dark',
  'primary-fixed',
  'primary-fixed-dim',
  'primary-hover',
  'primary-light',
  'primary-text',
  'secondary',
  'secondary-active',
  'secondary-container',
  'secondary-dark',
  'secondary-fixed',
  'secondary-fixed-dim',
  'secondary-hover',
  'secondary-light',
  'secondary-text',
  'success',
  'success-active',
  'success-container',
  'success-hover',
  'success-light',
  'success-text',
  'surface',
  'surface-bright',
  'surface-container',
  'surface-container-high',
  'surface-container-highest',
  'surface-container-low',
  'surface-container-lowest',
  'surface-dim',
  'surface-hover',
  'surface-secondary',
  'surface-tint',
  'surface-variant',
  'tertiary',
  'tertiary-container',
  'tertiary-fixed',
  'tertiary-fixed-dim',
  'warning',
  'warning-container',
  'warning-light',
  'warning-text',
] as const satisfies readonly ThemeColor[]

/** The hues of the standard palette, as `PaletteColor` names them. */
const PALETTE_HUES = [
  'slate',
  'gray',
  'zinc',
  'neutral',
  'stone',
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
  'rose',
] as const
/** The steps of a hue of the standard palette. */
const PALETTE_SHADES = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950] as const
/** Every colour of the standard palette: `slate-50` to `rose-950`, each one of `PaletteColor`. */
export const PALETTE_COLORS = PALETTE_HUES.flatMap((hue) =>
  PALETTE_SHADES.map((shade) => `${hue}-${shade}`),
)
/** The palette colour this table would miss: it names none. */
type PaletteColorMissing = Exclude<PaletteColor, (typeof PALETTE_COLORS)[number]>
const paletteIsWhole: [PaletteColorMissing] extends [never] ? true : never = true
void paletteIsWhole
/**
 * Every colour the table writes by name: the theme's roles, the five that are the same in any
 * theme, and the standard palette. A colour an app adds it writes too: its name is the app's to
 * declare, in `AppColors`.
 */
export const COLOR_NAMES = [...THEME_COLORS, ...PALETTE_COLORS]
/** A few palette colours, to try a primitive with. */
export const PALETTE_SAMPLE = ['slate-50', 'emerald-500', 'rose-950'] as const
/**
 * The keys of a condition whose value is one of a fixed set of names. A switch is left out, and
 * so is a key whose value is any name the app gives (`name`, `descendants`) or a width of its own.
 */
export type NamedConditionKey = Exclude<
  keyof StyleCondition,
  'first' | 'last' | 'dark' | 'rtl' | 'print' | 'important' | 'children' | 'name' | 'descendants'
>
/**
 * The names one such key takes: `on` a state, or several; `from` and `below` a step of the theme's
 * scale (a width of the app's own, `{ px: 480 }`, is a value and not a name, so no list has it).
 */
export type ConditionValue<K extends keyof StyleCondition> = K extends 'on'
  ? ElementState
  : K extends 'from' | 'below'
    ? ResponsiveBreakpoint
    : NonNullable<StyleCondition[K]>

/**
 * The names each key of a condition takes. The reading of a class, the check a development
 * build makes and the message of that check all read this table.
 */
export const CONDITION_VALUES: {
  readonly [K in NamedConditionKey]: readonly ConditionValue<K>[]
} = {
  on: ['hover', 'focus', 'focus-visible', 'focus-within', 'active', 'disabled', 'enabled', 'open'],
  group: ['hover', 'focus-within', 'focus', 'open'],
  peer: ['checked', 'focus-visible', 'focus', 'disabled'],
  from: ['sm', 'md', 'lg', 'xl'],
  below: ['sm', 'md', 'lg', 'xl'],
  part: ['placeholder', 'selection', 'marker', 'before', 'after'],
}

/** The padding properties of `sp`. */
export const PADDING_PROPERTIES: readonly string[] = [
  'p',
  'px',
  'py',
  'pt',
  'pb',
  'pl',
  'pr',
] satisfies readonly SpacingProperty[]
/** The margin properties of `sp`: the ones that also take `'auto'` and a negative step. */
export const MARGIN_PROPERTIES: readonly string[] = [
  'm',
  'mx',
  'my',
  'mt',
  'mb',
  'ml',
  'mr',
  'me',
  'ms',
] satisfies readonly SpacingProperty[]

/**
 * An argument with named options. Its type keeps their names, so a compile-time check can hold
 * them to the parameters of the interface.
 */
export interface EnumArg<Options extends Record<string, string> = Record<string, string>> {
  readonly kind: 'enum'
  readonly options: Options
}

/** A `side` argument: where its text goes in the class, and the sides it may name. */
export interface SideArg<
  Place extends 'infix' | 'suffix' | 'utility' = 'infix' | 'suffix' | 'utility',
  Options extends Record<string, string> = Record<string, string>,
> {
  readonly kind: 'side'
  /** `infix` sits between the utility and its value, `suffix` inside the utility's name, `utility` replaces it. */
  readonly place: Place
  readonly options: Options
  /**
   * The text written where the call leaves the side out and that is not one side of them: `m`,
   * every side together (`scroll-m-8`).
   */
  readonly omitted?: string
}

/** An argument that takes a value of any of several kinds. */
export interface OneArg<Parts extends readonly ArgSpec[] = readonly ArgSpec[]> {
  readonly kind: 'one'
  readonly of: Parts
}

/**
 * How one argument is written into a class and read back. `optional` arguments take
 * `fallback` when left out.
 */
export type ArgSpec =
  | EnumArg
  | { readonly kind: 'spacing' }
  | { readonly kind: 'signedSpacing' }
  | { readonly kind: 'integer' }
  | { readonly kind: 'signedInteger' }
  | { readonly kind: 'number' }
  | {
      readonly kind: 'length'
      readonly keywords?: readonly string[]
      /** Any bare number is a value too, not only a spacing step (a width may be 13 steps). */
      readonly anyNumber?: true
      /** A value written in brackets (`'[440px]'`) is still accepted, where a type of the interface still has it. */
      readonly brackets?: true
    }
  | { readonly kind: 'signedLength' }
  /** A length that is always written with its unit (`[2rem]`): a corner radius, a ring width, a text size. */
  | { readonly kind: 'measure' }
  /** A whole number from 1 to 12: a number of columns, rows or lines. */
  | { readonly kind: 'count' }
  | { readonly kind: 'color' }
  | { readonly kind: 'alpha' }
  /** A width and a height, written as `4/3`. */
  | { readonly kind: 'ratio' }
  /** A number with no unit, written in brackets and passed as `{ ratio: number }`. */
  | { readonly kind: 'bracketNumber' }
  /** A number of ems, passed as `{ em: number }`. */
  | { readonly kind: 'em' }
  /** A percentage of a whole: a whole number bare (`opacity-50`), else in brackets (`opacity-[12.5%]`). */
  | { readonly kind: 'percent' }
  /** A share of a grid's free room, passed as `{ fr: number }` and written `1.5fr`. */
  | { readonly kind: 'fr' }
  /** A list of grid tracks, written in brackets and joined with underscores (`grid-cols-[1fr_320px]`). */
  | { readonly kind: 'tracks' }
  /** One grid track, for the rows or columns a grid adds: `auto`, or in brackets (`auto-rows-[180px]`). */
  | { readonly kind: 'track' }
  /** Text as it is given, written in brackets in quotes (`content-['…']`). */
  | { readonly kind: 'quoted' }
  /** The address of a picture, written in brackets in quotes (`bg-[url('https://…/a.png')]`). */
  | { readonly kind: 'url' }
  /** A number always written in brackets (`aspect-[1.5]`): the utility has no bare numbers. */
  | { readonly kind: 'bracket' }
  /** A font family the app declares, written as the theme writes one (`font-handwriting`) or in quotes (`font-['Inter']`). */
  | { readonly kind: 'font' }
  /** A shadow described by its parts (`shadow-[0_12px_40px_rgba(15,15,35,0.06)]`), one or several. */
  | { readonly kind: 'boxShadow' }
  /** A gradient along a line, by its angle and its stops (`bg-[linear-gradient(135deg,#667eea,#764ba2)]`). */
  | { readonly kind: 'gradient' }
  /** The roundness of each corner, written in brackets from top left round to bottom left (`rounded-[4px_16px_16px_16px]`). */
  | { readonly kind: 'radii' }
  | SideArg
  | OneArg

/** An argument the interface makes optional: `fallback` is used when it is left out. */
export type OptionalArg<Arg extends ArgSpec = ArgSpec> = Arg & {
  readonly optional: true
  readonly fallback: number | string
}

/**
 * One primitive: the utility its class starts with and the arguments, in the interface's order.
 * `Args` keeps the names of the options, for the compile-time check against the interface.
 */
export interface PrimitiveSpec<
  Args extends readonly (ArgSpec | OptionalArg)[] = readonly (ArgSpec | OptionalArg)[],
> {
  readonly utility: string
  readonly args: Args
  /** A negative value is written as a minus in front of the whole class. */
  readonly negative?: boolean
}

/** `option` is the class's own text: every option maps to itself. */
const same = <const Options extends readonly string[]>(
  ...options: Options
): Record<Options[number], string> =>
  // Built here from the options alone, so each option is a key.
  Object.fromEntries(options.map((option) => [option, option])) as Record<Options[number], string>
const optional = <const Arg extends ArgSpec>(
  spec: Arg,
  fallback: number | string,
): OptionalArg<Arg> => Object.assign(spec, { optional: true as const, fallback })
const named = <const Options extends readonly string[]>(
  ...options: Options
): EnumArg<Record<Options[number], string>> => ({ kind: 'enum', options: same(...options) })
/** An argument whose options are written with other text than their names. */
const mapped = <const Options extends Record<string, string>>(
  options: Options,
): EnumArg<Options> => ({
  kind: 'enum',
  options,
})
/** A primitive whose options are whole class names. */
const classes = <const Options extends Record<string, string>>(
  options: Options,
): PrimitiveSpec<readonly [EnumArg<Options>]> => ({
  utility: '',
  args: [{ kind: 'enum', options }],
})
/** A primitive with no argument that is one class. */
const flag = (className: string): PrimitiveSpec<readonly [EnumArg<{ '': string }>]> =>
  classes({ '': className })
/**
 * A side as the class writes it: an argument that is one of `options`' names, each written as its
 * own name or as the text the option gives.
 */
const side = <
  const Place extends 'infix' | 'suffix' | 'utility',
  const Options extends readonly string[] | Record<string, string>,
>(
  place: Place,
  options: Options,
): SideArg<Place, Options extends readonly string[] ? Record<Options[number], string> : Options> =>
  ({
    kind: 'side',
    place,
    options: Array.isArray(options) ? same(...options) : options,
  }) as SideArg<
    Place,
    Options extends readonly string[] ? Record<Options[number], string> : Options
  >
/**
 * A side the call may leave out, written then as `omitted`, a text of its own: every side together
 * (`scroll-m-8`).
 */
const sideLeftOut = <
  const Place extends 'infix' | 'suffix' | 'utility',
  const Options extends Record<string, string>,
>(
  place: Place,
  options: Options,
  omitted: string,
): OptionalArg<SideArg<Place, Options>> =>
  // Written here from the options alone, as `side` is, so each option is a key.
  ({
    kind: 'side',
    place,
    options,
    optional: true,
    fallback: '',
    omitted,
  }) as OptionalArg<SideArg<Place, Options>>
const SIDES = ['top', 'right', 'bottom', 'left'] as const
/** The sides of a border as the class writes them. */
const BORDER_SIDES = { top: 't', right: 'r', bottom: 'b', left: 'l', x: 'x', y: 'y' }
const COLOR_WITH_ALPHA = [
  { kind: 'color' },
  optional({ kind: 'alpha' }, 0),
] as const satisfies readonly (ArgSpec | OptionalArg)[]

/**
 * One primitive's entry. It is a function, not a bare object, so that `args` is read as a tuple,
 * one type per parameter, for the compile-time check against the interface.
 */
const entry = <const Args extends readonly (ArgSpec | OptionalArg)[]>(spec: {
  readonly utility: string
  readonly args: Args
  readonly negative?: boolean
}): PrimitiveSpec<Args> => spec

// ---- Colour ----

const COLOR_SPECS = {
  textColor: entry({ utility: 'text', args: COLOR_WITH_ALPHA }),
  bgColor: entry({ utility: 'bg', args: COLOR_WITH_ALPHA }),
  borderColor: entry({
    utility: 'border',
    args: [
      { kind: 'color' },
      optional({ kind: 'side', place: 'infix', options: BORDER_SIDES }, ''),
      optional({ kind: 'alpha' }, 0),
    ],
  }),
  ringColor: entry({ utility: 'ring', args: COLOR_WITH_ALPHA }),
  ringOffsetColor: entry({ utility: 'ring-offset', args: [{ kind: 'color' }] }),
  outlineColor: entry({ utility: 'outline', args: COLOR_WITH_ALPHA }),
  shadowColor: entry({ utility: 'shadow', args: COLOR_WITH_ALPHA }),
  dividerColor: entry({ utility: 'divide', args: COLOR_WITH_ALPHA }),
  decorationColor: entry({ utility: 'decoration', args: COLOR_WITH_ALPHA }),
  accentColor: entry({ utility: 'accent', args: [{ kind: 'color' }] }),
  caretColor: entry({ utility: 'caret', args: [{ kind: 'color' }] }),
  fillColor: entry({ utility: 'fill', args: [{ kind: 'color' }] }),
  fillNone: flag('fill-none'),
  strokeColor: entry({ utility: 'stroke', args: COLOR_WITH_ALPHA }),
  strokeWidth: entry({ utility: 'stroke', args: [{ kind: 'integer' }] }),
  gradientFrom: entry({ utility: 'from', args: COLOR_WITH_ALPHA }),
  gradientVia: entry({ utility: 'via', args: COLOR_WITH_ALPHA }),
  gradientTo: entry({ utility: 'to', args: COLOR_WITH_ALPHA }),
  bgPosition: entry({
    utility: 'bg',
    args: [
      named(
        'center',
        'top',
        'bottom',
        'left',
        'right',
        'top-left',
        'top-right',
        'bottom-left',
        'bottom-right',
      ),
    ],
  }),
} satisfies Record<string, PrimitiveSpec>

// ---- Layout ----

const LAYOUT_SPECS = {
  display: classes(
    same(
      'block',
      'inline',
      'inline-block',
      'flex',
      'inline-flex',
      'grid',
      'inline-grid',
      'table',
      'table-cell',
      'table-row',
      'contents',
      'hidden',
    ),
  ),
  displayBlock: flag('block'),
  displayInlineBlock: flag('inline-block'),
  displayContents: flag('contents'),
  flexDirection: entry({
    utility: 'flex',
    args: [named('row', 'row-reverse', 'col', 'col-reverse')],
  }),
  flexWrap: entry({ utility: 'flex', args: [named('wrap', 'nowrap', 'wrap-reverse')] }),
  alignItems: entry({
    utility: 'items',
    args: [named('start', 'center', 'end', 'stretch', 'baseline')],
  }),
  justifyContent: entry({
    utility: 'justify',
    args: [named('start', 'center', 'end', 'between', 'around', 'evenly')],
  }),
  alignSelf: entry({ utility: 'self', args: [named('auto', 'start', 'center', 'end', 'stretch')] }),
  flexFactor: entry({
    utility: 'flex',
    args: [{ kind: 'one', of: [named('auto', 'initial', 'none'), { kind: 'number' }] }],
  }),
  flexShrink: entry({ utility: 'shrink', args: [{ kind: 'integer' }] }),
  flexGrow: entry({ utility: 'grow', args: [optional({ kind: 'integer' }, 1)] }),
  gap: entry({
    utility: 'gap',
    args: [{ kind: 'one', of: [{ kind: 'spacing' }, { kind: 'measure' }] }],
  }),
  rowGap: entry({
    utility: 'gap-y',
    args: [{ kind: 'one', of: [{ kind: 'spacing' }, { kind: 'measure' }] }],
  }),
  columnGap: entry({
    utility: 'gap-x',
    args: [{ kind: 'one', of: [{ kind: 'spacing' }, { kind: 'measure' }] }],
  }),
  spaceBetween: entry({
    utility: 'space',
    args: [
      { kind: 'one', of: [{ kind: 'spacing' }, { kind: 'signedSpacing' }] },
      optional(
        { kind: 'side', place: 'suffix', options: { vertical: 'y', horizontal: 'x' } },
        'vertical',
      ),
    ],
    negative: true,
  }),
  gridColumns: entry({ utility: 'grid-cols', args: [{ kind: 'count' }] }),
  gridRows: entry({ utility: 'grid-rows', args: [{ kind: 'count' }] }),
  gridTemplate: entry({
    utility: 'grid',
    args: [{ kind: 'tracks' }, optional(side('suffix', { x: 'cols', y: 'rows' }), 'x')],
  }),
  gridAutoTracks: entry({
    utility: 'auto',
    args: [{ kind: 'track' }, optional(side('suffix', { y: 'rows', x: 'cols' }), 'y')],
  }),
  tableBorders: classes({ collapse: 'border-collapse', separate: 'border-separate' }),
  borderSpacing: entry({
    utility: 'border-spacing',
    args: [{ kind: 'one', of: [{ kind: 'spacing' }, { kind: 'measure' }] }],
  }),
  snapType: classes({ both: 'snap-both', x: 'snap-x', y: 'snap-y', none: 'snap-none' }),
  snapAlign: entry({ utility: 'snap', args: [named('start', 'end', 'center')] }),
  snapStrictness: entry({ utility: 'snap', args: [named('mandatory', 'proximity')] }),
  columnSpan: entry({
    utility: 'col-span',
    args: [{ kind: 'one', of: [named('full'), { kind: 'count' }] }],
  }),
  rowSpan: entry({
    utility: 'row-span',
    args: [{ kind: 'one', of: [named('full'), { kind: 'count' }] }],
  }),
  columnStart: entry({
    utility: 'col-start',
    args: [{ kind: 'one', of: [named('auto'), { kind: 'integer' }] }],
  }),
  columnEnd: entry({
    utility: 'col-end',
    args: [{ kind: 'one', of: [named('auto'), { kind: 'integer' }] }],
  }),
  order: entry({
    utility: 'order',
    args: [{ kind: 'one', of: [named('first', 'last', 'none'), { kind: 'integer' }] }],
  }),
  placeItems: entry({ utility: 'place-items', args: [named('start', 'center', 'end', 'stretch')] }),
  justifyItems: entry({
    utility: 'justify-items',
    args: [named('start', 'center', 'end', 'stretch')],
  }),
  justifySelf: entry({
    utility: 'justify-self',
    args: [named('auto', 'start', 'center', 'end', 'stretch')],
  }),
  boxSizing: classes({ border: 'box-border', content: 'box-content' }),
  visibility: classes({ visible: 'visible', hidden: 'invisible', collapse: 'collapse' }),
  scrollBehavior: classes({ auto: 'scroll-auto', smooth: 'scroll-smooth' }),
} satisfies Record<string, PrimitiveSpec>

// ---- Size ----

const SIZE_SPECS = {
  w: entry({
    utility: 'w',
    args: [
      {
        kind: 'length',
        anyNumber: true,
        brackets: true,
        keywords: ['px', 'full', 'auto', 'screen', 'fit', 'min', 'max'],
      },
    ],
  }),
  h: entry({
    utility: 'h',
    args: [
      {
        kind: 'length',
        anyNumber: true,
        brackets: true,
        keywords: ['px', 'full', 'screen', 'auto', 'fit'],
      },
    ],
  }),
  minW: entry({
    utility: 'min-w',
    args: [
      {
        kind: 'length',
        anyNumber: true,
        brackets: true,
        keywords: ['px', 'full', 'min', 'max', 'auto', 'screen', 'fit'],
      },
    ],
  }),
  minH: entry({
    utility: 'min-h',
    args: [
      {
        kind: 'length',
        anyNumber: true,
        brackets: true,
        keywords: ['px', 'full', 'screen', 'auto', 'fit'],
      },
    ],
  }),
  maxW: entry({
    utility: 'max-w',
    args: [
      {
        kind: 'length',
        brackets: true,
        keywords: [
          'none',
          'xs',
          'sm',
          'md',
          'lg',
          'xl',
          '2xl',
          '3xl',
          '4xl',
          '5xl',
          '6xl',
          '7xl',
          'full',
          'prose',
          'screen-sm',
          'screen-md',
          'screen-lg',
          'screen-xl',
          'screen-2xl',
        ],
      },
    ],
  }),
  maxH: entry({
    utility: 'max-h',
    args: [{ kind: 'length', brackets: true, keywords: ['px', 'full', 'screen', 'fit', 'none'] }],
  }),
  flexBasis: entry({
    utility: 'basis',
    args: [{ kind: 'length', keywords: ['auto', 'full'] }],
  }),
  aspectRatio: entry({
    utility: 'aspect',
    args: [
      {
        kind: 'one',
        of: [named('auto', 'square', 'video'), { kind: 'ratio' }, { kind: 'bracket' }],
      },
    ],
  }),
  shrink0: flag('shrink-0'),
} satisfies Record<string, PrimitiveSpec>

// ---- Position ----

const POSITION_SPECS = {
  position: classes(same('static', 'relative', 'absolute', 'fixed', 'sticky')),
  offset: entry({
    utility: '',
    args: [
      side('utility', [...SIDES, 'start', 'end']),
      { kind: 'one', of: [{ kind: 'signedLength' }, named('auto')] },
    ],
    negative: true,
  }),
  inset: entry({
    utility: 'inset',
    args: [
      { kind: 'one', of: [{ kind: 'signedLength' }, named('auto')] },
      optional(side('infix', ['x', 'y']), ''),
    ],
    negative: true,
  }),
  inset0: flag('inset-0'),
  zIndex: entry({ utility: 'z', args: [{ kind: 'signedInteger' }], negative: true }),
  scrollMargin: entry({
    utility: 'scroll',
    args: [
      { kind: 'one', of: [{ kind: 'spacing' }, { kind: 'measure' }] },
      // Every side together is the utility's `m` (`scroll-m-8`); `scroll-8` is no class.
      sideLeftOut(
        'suffix',
        { top: 'mt', right: 'mr', bottom: 'mb', left: 'ml', x: 'mx', y: 'my' },
        'm',
      ),
    ],
  }),
} satisfies Record<string, PrimitiveSpec>

// ---- Typography ----

const TYPOGRAPHY_SPECS = {
  textSize: entry({
    utility: 'text',
    args: [
      {
        kind: 'one',
        of: [
          named(
            'xs',
            'sm',
            'base',
            'lg',
            'xl',
            '2xl',
            '3xl',
            '4xl',
            '5xl',
            '6xl',
            '7xl',
            '8xl',
            '9xl',
          ),
          { kind: 'measure' },
        ],
      },
    ],
  }),
  fontFamily: entry({
    utility: 'font',
    args: [
      {
        kind: 'one',
        of: [
          named('sans', 'serif', 'mono', 'body', 'label', 'display', 'headline'),
          { kind: 'font' },
        ],
      },
    ],
  }),
  fontWeight: entry({
    utility: 'font',
    args: [
      {
        kind: 'one',
        of: [
          named(
            'thin',
            'extralight',
            'light',
            'normal',
            'medium',
            'semibold',
            'bold',
            'extrabold',
            'black',
          ),
          // A number the scale does not name, as Tailwind writes one (`font-[200]`; `font-200` is no class).
          { kind: 'bracket' },
        ],
      },
    ],
  }),
  letterSpacing: entry({
    utility: 'tracking',
    args: [
      {
        kind: 'one',
        of: [named('tighter', 'tight', 'normal', 'wide', 'wider', 'widest'), { kind: 'em' }],
      },
    ],
  }),
  lineHeight: entry({
    utility: 'leading',
    args: [
      {
        kind: 'one',
        of: [
          named('none', 'tight', 'snug', 'normal', 'relaxed', 'loose'),
          { kind: 'spacing' },
          { kind: 'bracketNumber' },
          { kind: 'measure' },
        ],
      },
    ],
  }),
  textAlign: entry({
    utility: 'text',
    args: [named('left', 'center', 'right', 'justify', 'start', 'end')],
  }),
  textTransform: classes({
    uppercase: 'uppercase',
    lowercase: 'lowercase',
    capitalize: 'capitalize',
    normal: 'normal-case',
  }),
  textDecoration: classes({
    underline: 'underline',
    overline: 'overline',
    'line-through': 'line-through',
    none: 'no-underline',
  }),
  underlineOffset: entry({ utility: 'underline-offset', args: [{ kind: 'integer' }] }),
  decorationThickness: entry({
    utility: 'decoration',
    args: [{ kind: 'one', of: [{ kind: 'integer' }, { kind: 'measure' }] }],
  }),
  whiteSpace: entry({
    utility: 'whitespace',
    args: [named('normal', 'nowrap', 'pre', 'pre-line', 'pre-wrap', 'break-spaces')],
  }),
  wordBreak: classes({
    normal: 'break-normal',
    words: 'break-words',
    all: 'break-all',
    keep: 'break-keep',
    anywhere: 'wrap-anywhere',
  }),
  lineClamp: entry({ utility: 'line-clamp', args: [{ kind: 'count' }] }),
  tabularNumbers: flag('tabular-nums'),
  antialiased: flag('antialiased'),
  verticalAlign: entry({
    utility: 'align',
    args: [
      {
        kind: 'one',
        of: [
          named('baseline', 'top', 'middle', 'bottom', 'text-top', 'text-bottom'),
          { kind: 'measure' },
        ],
      },
    ],
  }),
  textTruncate: flag('truncate'),
  notItalic: flag('not-italic'),
  textWrap: classes({
    wrap: 'text-wrap',
    nowrap: 'text-nowrap',
    balance: 'text-balance',
    pretty: 'text-pretty',
  }),
  content: entry({
    utility: 'content',
    args: [{ kind: 'one', of: [named('none'), { kind: 'quoted' }] }],
  }),
} satisfies Record<string, PrimitiveSpec>

/** The sizes of the theme's blur scale, as the class writes them. */
const BLUR = mapped({
  default: '',
  none: 'none',
  sm: 'sm',
  md: 'md',
  lg: 'lg',
  xl: 'xl',
  '2xl': '2xl',
  '3xl': '3xl',
})

// ---- Surfaces ----

const SURFACE_SPECS = {
  cornerRadius: entry({
    utility: 'rounded',
    args: [
      {
        kind: 'one',
        of: [
          mapped({
            default: '',
            none: 'none',
            sm: 'sm',
            md: 'md',
            lg: 'lg',
            xl: 'xl',
            '2xl': '2xl',
            '3xl': '3xl',
            full: 'full',
          }),
          { kind: 'measure' },
        ],
      },
      optional(
        {
          kind: 'side',
          place: 'infix',
          options: {
            top: 't',
            right: 'r',
            bottom: 'b',
            left: 'l',
            'top-left': 'tl',
            'top-right': 'tr',
            'bottom-right': 'br',
            'bottom-left': 'bl',
          },
        },
        '',
      ),
    ],
  }),
  roundedFull: flag('rounded-full'),
  cornerRadii: entry({ utility: 'rounded', args: [{ kind: 'radii' }] }),
  borderWidth: entry({
    utility: 'border',
    args: [
      optional({ kind: 'one', of: [{ kind: 'integer' }, { kind: 'measure' }] }, 1),
      optional({ kind: 'side', place: 'infix', options: BORDER_SIDES }, ''),
    ],
  }),
  borderStyle: classes({
    solid: 'border-solid',
    dashed: 'border-dashed',
    dotted: 'border-dotted',
    double: 'border-double',
    hidden: 'border-hidden',
    none: 'border-none',
  }),
  divider: entry({
    utility: 'divide',
    args: [side('suffix', ['x', 'y']), optional({ kind: 'integer' }, 1)],
  }),
  shadow: entry({
    utility: 'shadow',
    args: [
      optional(
        {
          kind: 'one',
          of: [
            mapped({
              default: '',
              none: 'none',
              '2xs': '2xs',
              xs: 'xs',
              sm: 'sm',
              md: 'md',
              lg: 'lg',
              xl: 'xl',
              '2xl': '2xl',
              inner: 'inner',
            }),
            { kind: 'measure' },
            { kind: 'boxShadow' },
          ],
        },
        'default',
      ),
    ],
  }),
  dropShadow: entry({
    utility: 'drop-shadow',
    args: [
      optional(
        mapped({
          default: '',
          none: 'none',
          xs: 'xs',
          sm: 'sm',
          md: 'md',
          lg: 'lg',
          xl: 'xl',
          '2xl': '2xl',
        }),
        'default',
      ),
    ],
  }),
  ring: entry({
    utility: 'ring',
    args: [optional({ kind: 'one', of: [{ kind: 'integer' }, { kind: 'measure' }] }, 1)],
  }),
  ringInset: flag('ring-inset'),
  ringOffset: entry({ utility: 'ring-offset', args: [{ kind: 'integer' }] }),
  outline: entry({
    utility: 'outline',
    args: [
      optional(
        { kind: 'one', of: [named('none', 'hidden'), { kind: 'integer' }, { kind: 'measure' }] },
        1,
      ),
    ],
  }),
  outlineStyle: classes({
    solid: 'outline-solid',
    dashed: 'outline-dashed',
    dotted: 'outline-dotted',
    double: 'outline-double',
  }),
  outlineOffset: entry({
    utility: 'outline-offset',
    args: [{ kind: 'signedInteger' }],
    negative: true,
  }),
  opacity: entry({ utility: 'opacity', args: [{ kind: 'percent' }] }),
  mixBlend: classes({
    normal: 'mix-blend-normal',
    multiply: 'mix-blend-multiply',
    screen: 'mix-blend-screen',
    overlay: 'mix-blend-overlay',
    darken: 'mix-blend-darken',
    lighten: 'mix-blend-lighten',
  }),
  isolate: flag('isolate'),
  overflow: entry({
    utility: 'overflow',
    args: [
      named('visible', 'hidden', 'clip', 'scroll', 'auto'),
      optional(side('infix', ['x', 'y']), ''),
    ],
  }),

  // ---- Background ----

  gradientDirection: entry({
    utility: 'bg-gradient',
    args: [
      mapped({
        t: 'to-t',
        tr: 'to-tr',
        r: 'to-r',
        br: 'to-br',
        b: 'to-b',
        bl: 'to-bl',
        l: 'to-l',
        tl: 'to-tl',
      }),
    ],
  }),
  bgClip: entry({ utility: 'bg-clip', args: [named('border', 'padding', 'content', 'text')] }),
  bgSize: classes({ auto: 'bg-auto', cover: 'bg-cover', contain: 'bg-contain' }),
  bgRepeat: classes({
    repeat: 'bg-repeat',
    'no-repeat': 'bg-no-repeat',
    'repeat-x': 'bg-repeat-x',
    'repeat-y': 'bg-repeat-y',
  }),
  bgAttachment: classes({ fixed: 'bg-fixed', local: 'bg-local', scroll: 'bg-scroll' }),
  bgGradient: entry({ utility: 'bg', args: [{ kind: 'gradient' }] }),
  bgImage: entry({ utility: 'bg', args: [{ kind: 'url' }] }),

  // ---- Effects ----

  blur: entry({
    utility: 'blur',
    args: [optional({ kind: 'one', of: [BLUR, { kind: 'measure' }] }, 'default')],
  }),
  backdropBlur: entry({
    utility: 'backdrop-blur',
    args: [optional({ kind: 'one', of: [BLUR, { kind: 'measure' }] }, 'default')],
  }),
  brightness: entry({ utility: 'brightness', args: [{ kind: 'percent' }] }),
  // The whole of the colour removed (`grayscale`) unless a percentage is given.
  grayscale: entry({ utility: 'grayscale', args: [optional({ kind: 'percent' }, 100)] }),
  invert: flag('invert'),

  // ---- Motion ----

  transition: entry({
    utility: 'transition',
    args: [
      optional(
        mapped({
          default: '',
          none: 'none',
          all: 'all',
          colors: 'colors',
          opacity: 'opacity',
          shadow: 'shadow',
          transform: 'transform',
          width: '[width]',
          height: '[height]',
          'stroke-dashoffset': '[stroke-dashoffset]',
        }),
        'default',
      ),
    ],
  }),
  duration: entry({ utility: 'duration', args: [{ kind: 'integer' }] }),
  ease: entry({ utility: 'ease', args: [named('linear', 'in', 'out', 'in-out')] }),
  animation: entry({
    utility: 'animate',
    args: [named('none', 'spin', 'ping', 'pulse', 'bounce')],
  }),
  scale: entry({
    utility: 'scale',
    args: [{ kind: 'one', of: [{ kind: 'integer' }, { kind: 'bracketNumber' }] }],
  }),
  rotate: entry({ utility: 'rotate', args: [{ kind: 'signedInteger' }], negative: true }),
  rotateX: entry({ utility: 'rotate-x', args: [{ kind: 'signedInteger' }], negative: true }),
  rotateY: entry({ utility: 'rotate-y', args: [{ kind: 'signedInteger' }], negative: true }),
  skewX: entry({ utility: 'skew-x', args: [{ kind: 'signedInteger' }], negative: true }),
  skewY: entry({ utility: 'skew-y', args: [{ kind: 'signedInteger' }], negative: true }),
  preserve3d: flag('transform-3d'),
  translateX: entry({ utility: 'translate-x', args: [{ kind: 'signedLength' }], negative: true }),
  translateY: entry({ utility: 'translate-y', args: [{ kind: 'signedLength' }], negative: true }),
  transformOrigin: entry({
    utility: 'origin',
    args: [
      named(
        'center',
        'top',
        'bottom',
        'left',
        'right',
        'top-left',
        'top-right',
        'bottom-right',
        'bottom-left',
      ),
    ],
  }),

  // ---- Interaction and media ----

  cursor: entry({
    utility: 'cursor',
    args: [
      named(
        'pointer',
        'default',
        'text',
        'move',
        'not-allowed',
        'wait',
        'progress',
        'help',
        'crosshair',
        'grab',
        'grabbing',
        'ew-resize',
        'ns-resize',
        'nesw-resize',
        'nwse-resize',
        'col-resize',
        'row-resize',
        'none',
      ),
    ],
  }),
  cursorPointer: flag('cursor-pointer'),
  pointerEvents: entry({ utility: 'pointer-events', args: [named('none', 'auto')] }),
  pointerEventsAuto: flag('pointer-events-auto'),
  userSelect: entry({ utility: 'select', args: [named('none', 'text', 'all', 'auto')] }),
  touchAction: entry({
    utility: 'touch',
    args: [named('none', 'auto', 'pan-x', 'pan-y', 'manipulation')],
  }),
  resize: entry({ utility: 'resize', args: [mapped({ none: 'none', x: 'x', y: 'y', both: '' })] }),
  appearance: flag('appearance-none'),
  objectFit: entry({
    utility: 'object',
    args: [named('cover', 'contain', 'fill', 'none', 'scale-down')],
  }),
  objectCover: flag('object-cover'),
  objectPosition: entry({
    utility: 'object',
    args: [
      named(
        'center',
        'top',
        'bottom',
        'left',
        'right',
        'top-left',
        'top-right',
        'bottom-left',
        'bottom-right',
      ),
    ],
  }),
  listStyle: entry({
    utility: 'list',
    args: [named('none', 'disc', 'decimal', 'inside', 'outside')],
  }),
  mxAuto: flag('mx-auto'),
} satisfies Record<string, PrimitiveSpec>

/** Every primitive by member name, in the order a class is read back. */
// `satisfies` keeps the names of every option in the type, and still fails on a member of the
// interface that is missing here or on one here that the interface does not have.
export const PRIMITIVE_SPECS = {
  ...COLOR_SPECS,
  ...LAYOUT_SPECS,
  ...SIZE_SPECS,
  ...POSITION_SPECS,
  ...TYPOGRAPHY_SPECS,
  ...SURFACE_SPECS,
} satisfies Record<PrimitiveName, PrimitiveSpec>

/**
 * The members of the interface this table provides; `when`, `sp`, `stack`, `hideScrollbar`,
 * `hiddenBelow`, `hiddenFrom`, `enter`, `exit` and `appStyle` are written by hand.
 */
type PrimitiveName = Exclude<
  keyof UIClassMapPrimitives,
  | 'when'
  | 'sp'
  | 'stack'
  | 'hideScrollbar'
  | 'hiddenBelow'
  | 'hiddenFrom'
  | 'enter'
  | 'exit'
  | 'appStyle'
>
