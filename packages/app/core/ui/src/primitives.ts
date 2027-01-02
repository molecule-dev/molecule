/**
 * Style primitives of the ClassMap: typed values for colour, layout, type, surfaces and
 * motion, and the conditions a style applies under.
 *
 * @remarks
 * Every primitive takes theme tokens, numbers or named options and returns the bond's own
 * style reference, to pass to a `className` or compose with `cn()`. No primitive takes CSS
 * or a class name, so a bond for another platform implements the same members from the same
 * values. `getClassMap()` returns them beside the component and token members.
 *
 * A capability the web has and another platform may lack says so here and names what a
 * platform without it does. An implementation for another platform follows that contract
 * instead of inventing behaviour.
 *
 * A primitive that applies only in one situation goes through {@link UIClassMapPrimitives.when}:
 * `cm.when({ on: 'hover' }).textColor('primary')`.
 *
 * @module
 */

import type {
  FontWeightScale,
  HeightValue,
  MaxWidthScale,
  ResponsiveBreakpoint,
  SpacingOverrides,
  SpacingProperty,
  SpacingScale,
  TextScale,
  WidthValue,
} from './types.js'

// ============================================================================
// VALUES
// ============================================================================

/** A fraction of the parent's size. */
export type Fraction =
  | '1/2'
  | '1/3'
  | '2/3'
  | '1/4'
  | '3/4'
  | '1/5'
  | '2/5'
  | '3/5'
  | '4/5'
  | '1/6'
  | '5/6'
  | '1/8'
  | '3/8'
  | '5/8'
  | '7/8'
  | '1/12'
  | '5/12'
  | '7/12'
  | '11/12'

/**
 * A length that is always given with its unit, for a value that is not on the spacing
 * scale: a corner radius, a ring width, a text size.
 */
export type Measure = { px: number } | { rem: number } | { em: number }

/** An edge of the window a device keeps clear: a notch, a curved corner, a home bar. */
export type SafeAreaEdge = 'top' | 'bottom' | 'left' | 'right'

/**
 * The room the system keeps clear at one edge of the window, as a length for padding and
 * margins (`sp('pb', { safeArea: 'bottom' })`). The system sets it; it is `0` where it keeps
 * nothing clear.
 */
export interface SafeAreaInset {
  readonly safeArea: SafeAreaEdge
}

/**
 * A whole number. A percentage is a whole number of percent: `50`, never `0.5`. A fraction
 * written as a literal does not compile (`cm.opacity(0.5)`); a number held in a variable is
 * checked as the app runs in a development build.
 */
export type Whole<T extends number = number> = number extends T
  ? T
  : `${T}` extends `${bigint}`
    ? T
    : never

/**
 * Each step of the spacing scale pointing the other way, written beside its step. TypeScript
 * derives no negative number from a positive one, so a step the scale gains fails to build at the
 * type below until its negative is written here.
 */
type NegatedSteps = {
  0.5: -0.5
  1: -1
  1.5: -1.5
  2: -2
  2.5: -2.5
  3: -3
  3.5: -3.5
  4: -4
  4.5: -4.5
  5: -5
  5.5: -5.5
  6: -6
  6.5: -6.5
  7: -7
  7.5: -7.5
  8: -8
  8.5: -8.5
  9: -9
  9.5: -9.5
  10: -10
  10.5: -10.5
  11: -11
  11.5: -11.5
  12: -12
  14: -14
  16: -16
  20: -20
  24: -24
  28: -28
  32: -32
  36: -36
  40: -40
  44: -44
  48: -48
  52: -52
  56: -56
  60: -60
  64: -64
  72: -72
  80: -80
  96: -96
}

/** The negative steps of the spacing scale (a margin that pulls, an offset above). */
export type NegativeSpacingScale = NegatedSteps[Exclude<SpacingScale, 0>]

/** The negative fractions of the parent's size: each fraction, pointing the other way. */
export type NegativeFraction = `-${Fraction}` | '-full'

/**
 * A length. A bare number is a step of the theme's spacing scale (one step is the base
 * spacing unit, 4 px on the web); an object is a number with its unit.
 */
export type Length =
  | SpacingScale
  | Fraction
  | 'full'
  | { px: number }
  | { rem: number }
  | { em: number }
  | { percent: number }
  | { vh: number }
  | { vw: number }

/** A length that may also point the other way (negative). */
export type SignedLength =
  | Length
  | NegativeSpacingScale
  | NegativeFraction
  | { px: number }
  | { rem: number }
  | { em: number }
  | { percent: number }

/**
 * The colour roles of the standard theme: a primary brand colour and the colour readable on
 * it, containers and their "on" colours, surfaces in five levels, the text colours of a
 * surface, outlines, backgrounds and the status colours.
 *
 * A theme changes their values, never their names.
 */
export type ThemeColorRole =
  | 'background'
  | 'background-secondary'
  | 'background-tertiary'
  | 'border'
  | 'border-focus'
  | 'border-secondary'
  | 'error'
  | 'error-active'
  | 'error-container'
  | 'error-hover'
  | 'error-light'
  | 'error-text'
  | 'foreground'
  | 'foreground-inverse'
  | 'foreground-secondary'
  | 'foreground-tertiary'
  | 'info'
  | 'info-container'
  | 'info-light'
  | 'input-background'
  | 'inverse-on-surface'
  | 'inverse-primary'
  | 'inverse-surface'
  | 'on-background'
  | 'on-error'
  | 'on-error-container'
  | 'on-info-container'
  | 'on-primary'
  | 'on-primary-container'
  | 'on-primary-fixed'
  | 'on-primary-fixed-variant'
  | 'on-secondary'
  | 'on-secondary-container'
  | 'on-secondary-fixed'
  | 'on-secondary-fixed-variant'
  | 'on-success-container'
  | 'on-surface'
  | 'on-surface-variant'
  | 'on-tertiary'
  | 'on-tertiary-container'
  | 'on-tertiary-fixed'
  | 'on-tertiary-fixed-variant'
  | 'on-warning-container'
  | 'outline'
  | 'outline-variant'
  | 'overlay'
  | 'primary'
  | 'primary-active'
  | 'primary-container'
  | 'primary-dark'
  | 'primary-fixed'
  | 'primary-fixed-dim'
  | 'primary-hover'
  | 'primary-light'
  | 'primary-text'
  | 'secondary'
  | 'secondary-active'
  | 'secondary-container'
  | 'secondary-dark'
  | 'secondary-fixed'
  | 'secondary-fixed-dim'
  | 'secondary-hover'
  | 'secondary-light'
  | 'secondary-text'
  | 'success'
  | 'success-active'
  | 'success-container'
  | 'success-hover'
  | 'success-light'
  | 'success-text'
  | 'surface'
  | 'surface-bright'
  | 'surface-container'
  | 'surface-container-high'
  | 'surface-container-highest'
  | 'surface-container-low'
  | 'surface-container-lowest'
  | 'surface-dim'
  | 'surface-hover'
  | 'surface-secondary'
  | 'surface-tint'
  | 'surface-variant'
  | 'tertiary'
  | 'tertiary-container'
  | 'tertiary-fixed'
  | 'tertiary-fixed-dim'
  | 'warning'
  | 'warning-container'
  | 'warning-light'
  | 'warning-text'

/** The hues of the standard palette. */
export type PaletteHue =
  | 'slate'
  | 'gray'
  | 'zinc'
  | 'neutral'
  | 'stone'
  | 'red'
  | 'orange'
  | 'amber'
  | 'yellow'
  | 'lime'
  | 'green'
  | 'emerald'
  | 'teal'
  | 'cyan'
  | 'sky'
  | 'blue'
  | 'indigo'
  | 'violet'
  | 'purple'
  | 'fuchsia'
  | 'pink'
  | 'rose'

/** A step of a hue of the standard palette: 50 is the lightest and 950 the darkest. */
export type PaletteShade = 50 | 100 | 200 | 300 | 400 | 500 | 600 | 700 | 800 | 900 | 950

/** A colour of the standard palette: one hue at one step, such as `emerald-500`. */
export type PaletteColor = {
  [Hue in PaletteHue]: { [Shade in PaletteShade]: `${Hue}-${Shade}` }[PaletteShade]
}[PaletteHue]

/**
 * The colours an app adds to the theme's own, by name. An app declares each colour it uses in
 * `src/app-colors.d.ts`, and every styling bond answers that name. On the web it is a colour the
 * app's stylesheet defines (`--color-tile-absent`).
 *
 * @example
 * ```ts
 * // src/app-colors.d.ts
 * export {}
 *
 * declare module '@molecule/app-ui' {
 *   interface AppColors {
 *     'tile-absent': true
 *   }
 * }
 * ```
 */
// Empty until an app declares its colours: a declaration-merging target, so `keyof AppColors` is
// `never` until one does.
export interface AppColors {}

/**
 * The font families an app adds to the theme's own, by name. An app declares each family it uses
 * in `src/app-fonts.d.ts`, and every styling bond answers that name. On the web it is a family
 * the app's stylesheet defines (`--font-handwriting`) or one the app loads by name (`Inter`).
 *
 * @example
 * ```ts
 * // src/app-fonts.d.ts
 * export {}
 *
 * declare module '@molecule/app-ui' {
 *   interface AppFonts {
 *     Inter: true
 *     handwriting: true
 *   }
 * }
 * ```
 */
// Empty until an app declares its families: a declaration-merging target.
export interface AppFonts {}

/**
 * The styles an app defines for itself, by name, for an effect the style primitives do not
 * express: a patterned background, the typography of an article, a scrollbar hidden. An app
 * declares each name it uses in `src/app-styles.d.ts`, and calls it with
 * {@link UIClassMapPrimitives.appStyle}. On the web the app's stylesheet defines the rule under
 * that name; an app built for another platform implements the same name there.
 */
// Empty until an app declares its styles: a declaration-merging target.
export interface AppStyles {}

/** A colour as its red, green and blue shares, from 0 to 255, and how opaque it is, from 0 to 1 (`1` when left out). */
export interface RgbColor {
  readonly rgb: readonly [number, number, number]
  readonly alpha?: number
}

/** A colour written as a hex number, such as `#1a1a2e`. */
export type HexColor = `#${string}`

/**
 * A colour a shadow or a gradient stop takes: written as red, green and blue, as a hex number, as
 * a role of the theme or a colour the app adds ({@link AppColors}; each read from the theme's
 * variable for it), from a CSS variable, or as one of the colours that are the same in any theme:
 * `black`, `white`, `transparent` (nothing shown: a stop that fades out), `current` (the element's
 * own text colour) and `inherit`.
 */
export type EffectColor =
  | RgbColor
  | HexColor
  | ThemeColorRole
  | keyof AppColors
  | CssColorVariable
  | 'black'
  | 'white'
  | 'transparent'
  | 'current'
  | 'inherit'

/**
 * One shadow an element casts: how far it falls to the right and down, how far its edge blurs
 * and spreads beyond the element (each in whole pixels; a negative value falls or shrinks the
 * other way), and its colour.
 *
 * @remarks
 * A length left out is `0`. A spread needs a blur before it, as the web writes a shadow by
 * position. A shadow with no colour takes the element's own text colour, as the web does.
 *
 * `alpha` is how much of the colour the shadow shows, in percent of a whole. The web mixes the
 * colour towards transparent; a platform without that mixing shows the colour at that share of
 * its opacity, which is the same colour.
 *
 * `inset` is a shadow inside the element's edge, as the `inner` step of the shadow scale is.
 *
 * @example
 * ```tsx
 * cm.shadow({ y: 12, blur: 40, color: { rgb: [15, 15, 35], alpha: 0.06 } })
 * cm.shadow({ x: 0, y: 4, blur: 20, spread: -2, color: { var: '--shadow-ink' }, alpha: 4 })
 * cm.shadow([{ y: 4, blur: 20, color: 'primary', alpha: 4 }, { y: 12, blur: 40, spread: -8, color: 'primary', alpha: 8 }])
 * ```
 */
export interface BoxShadow {
  readonly inset?: boolean
  readonly x?: number
  readonly y?: number
  readonly blur?: number
  readonly spread?: number
  readonly color?: EffectColor
  /** How much of the colour the shadow shows, in percent of a whole: `50` is half. */
  readonly alpha?: number
}

/**
 * One colour band of a gradient: the colour, and where along the gradient it sits, as a
 * percentage of the way (`0` at the start, `100` at the end; left out at an end).
 */
export interface GradientStop {
  readonly color: EffectColor
  readonly at?: number
  /** How much of the colour the band shows, in percent of a whole: `50` is half. */
  readonly alpha?: number
}

/** Where a gradient line ends: an edge of the element, or a corner. */
export type GradientSide =
  'top' | 'right' | 'bottom' | 'left' | 'top-right' | 'bottom-right' | 'bottom-left' | 'top-left'

/**
 * A background that blends from one colour to another along a line: the stops, and where the
 * line runs. Either its angle in degrees, clockwise from pointing up (`135` runs to the bottom
 * right), or the edge or corner it runs to (`to: 'bottom-right'`: the line follows the element's
 * shape, where an angle does not); never both.
 */
export type LinearGradient =
  | {
      readonly angle: number
      readonly to?: undefined
      readonly stops: readonly GradientStop[]
    }
  | {
      readonly angle?: undefined
      readonly to: GradientSide
      readonly stops: readonly GradientStop[]
    }

/**
 * A colour read where the element sits, from a CSS variable: one the theme sets for each mode, or
 * one an element sets for itself (`style={{ '--chart-color': color }}`). Web only: a platform
 * without CSS variables has no value to read there, and shows none. `fallback` is the colour
 * shown where the variable is set to nothing.
 */
export interface CssColorVariable {
  /** The variable's name, starting with `--`. */
  readonly var: string
  /**
   * The colour shown where the variable is set to nothing: one the theme holds in every build,
   * such as a role of it (`'surface'`), `white`, or a hex number (`'#2a1c00'`). Left out, the
   * element shows no colour of its own where the variable names nothing.
   */
  readonly fallback?: Exclude<ThemeColor, PaletteColor | CssColorVariable>
}

/**
 * A colour a call takes: a role of the standard theme, a colour of the standard palette, a
 * colour the app adds ({@link AppColors}), a CSS variable, a colour written as a hex number
 * (`#1a1a2e`), or one of the five that are the same everywhere: `white`, `black`,
 * `transparent`, `current` (the element's own text colour) and `inherit`.
 *
 * @example
 * ```tsx
 * cm.bgColor('primary')
 * cm.bgColor('emerald-500', 15)
 * cm.bgColor('tile-absent')
 * cm.bgColor({ var: '--chart-color' })
 * cm.textColor('#1a1a2e')
 * ```
 */
export type ThemeColor =
  | ThemeColorRole
  | PaletteColor
  | keyof AppColors
  | CssColorVariable
  | HexColor
  | 'white'
  | 'black'
  | 'transparent'
  | 'current'
  | 'inherit'

/** A side of an element's border. */
export type BorderSide = 'top' | 'right' | 'bottom' | 'left'

/** One corner of an element. */
export type Corner = 'top-left' | 'top-right' | 'bottom-right' | 'bottom-left'

/** A corner, a side, or every corner when left out. */
export type Corners = BorderSide | Corner

/** The font families the standard theme provides. */
export type FontFamily = 'sans' | 'serif' | 'mono' | 'body' | 'label' | 'display' | 'headline'

/** How tightly letters sit together. */
export type LetterSpacing = 'tighter' | 'tight' | 'normal' | 'wide' | 'wider' | 'widest'

/** How much room a line of text gets. */
export type LineHeight =
  | 'none'
  | 'tight'
  | 'snug'
  | 'normal'
  | 'relaxed'
  | 'loose'
  | SpacingScale
  /** A multiple of the text size, such as `{ ratio: 1.4 }`. */
  | { ratio: number }

/** The kind of box an element forms. */
export type DisplayBox =
  | 'block'
  | 'inline'
  | 'inline-block'
  | 'flex'
  | 'inline-flex'
  | 'grid'
  | 'inline-grid'
  | 'table'
  | 'table-cell'
  | 'table-row'
  | 'contents'
  | 'hidden'

/** Where children sit on the cross axis. */
export type AlignItems = 'start' | 'center' | 'end' | 'stretch' | 'baseline'

/** How children are spread along the main axis. */
export type JustifyContent = 'start' | 'center' | 'end' | 'between' | 'around' | 'evenly'

/** A corner radius of the theme's radius scale, or a length. */
export type CornerRadius = 'default' | 'none' | 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '3xl' | 'full'

/** A shadow size of the theme's shadow scale: `inner` is a shadow inside the border. */
export type ShadowSize =
  'default' | 'none' | '2xs' | 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'inner'

/** A shadow size for the shadow behind an element's own shape, which has no inner shadow. */
export type DropShadowSize = 'default' | 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl'

/** A blur size of the theme's blur scale. */
export type BlurSize = 'default' | 'none' | 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '3xl'

/** How a line of text sits in its box. */
export type TextAlign = 'left' | 'center' | 'right' | 'justify' | 'start' | 'end'

/** How text is capitalised. */
export type TextTransform = 'uppercase' | 'lowercase' | 'capitalize' | 'normal'

/** A line drawn through or under text. */
export type TextDecoration = 'underline' | 'overline' | 'line-through' | 'none'

/** How spaces and line breaks in text are kept. */
export type WhiteSpace = 'normal' | 'nowrap' | 'pre' | 'pre-line' | 'pre-wrap' | 'break-spaces'

/** Where a long word may be cut to fit its line. */
export type WordBreak = 'normal' | 'words' | 'all' | 'keep' | 'anywhere'

/** What happens to content that does not fit its box. */
export type Overflow = 'visible' | 'hidden' | 'clip' | 'scroll' | 'auto'

/** The direction a gradient runs. */
export type GradientDirection = 't' | 'tr' | 'r' | 'br' | 'b' | 'bl' | 'l' | 'tl'

/**
 * Which property a transition animates. `width` and `height` animate a change of size;
 * `stroke-dashoffset` a line being drawn.
 */
export type TransitionKind =
  | 'none'
  | 'all'
  | 'default'
  | 'colors'
  | 'opacity'
  | 'shadow'
  | 'transform'
  | 'width'
  | 'height'
  | 'stroke-dashoffset'

/** How a scrolling container settles on its children: on both axes, one, or none. */
export type SnapAxis = 'both' | 'x' | 'y' | 'none'

/** Where a child of a scrolling container settles against the container's edge. */
export type SnapAlign = 'start' | 'end' | 'center'

/** Whether a scrolling container must stop at each child it snaps to, or may pass over several. */
export type SnapStrictness = 'mandatory' | 'proximity'

/** The least a grid track may be: nothing (`0`, so that it may shrink below what it holds), its content, or a length. */
export type GridTrackMin =
  0 | 'auto' | 'min-content' | 'max-content' | Measure | { percent: number }
/** The most a grid track may take: its content, a length, or a share of the free room. */
export type GridTrackMax =
  'auto' | 'min-content' | 'max-content' | Measure | { percent: number } | { fr: number }

/**
 * A grid track with a least and a most. `{ min: 0, max: { fr: 1 } }` is a share of the free
 * room that may shrink below what it holds (`minmax(0, 1fr)`), so that a long word or a wide
 * child cannot push the track past its share.
 */
export interface GridTrackRange {
  readonly min: GridTrackMin
  readonly max: GridTrackMax
}

/**
 * One track of a grid: content-sized (`'auto'`, `'min-content'`, `'max-content'`), a share of
 * the free room (`{ fr: 1 }`), a length with its unit (`{ px: 320 }`, `{ percent: 30 }`), or a
 * range of a least and a most ({@link GridTrackRange}).
 */
export type GridTrack =
  | 'auto'
  | 'min-content'
  | 'max-content'
  | { fr: number }
  | Measure
  | { percent: number }
  | GridTrackRange

/** The timing curve of a transition. */
export type Ease = 'linear' | 'in' | 'out' | 'in-out'

/** The theme's named animations. */
export type Animation = 'none' | 'spin' | 'ping' | 'pulse' | 'bounce'

/**
 * Where an element is at the far end of its animation into or out of view: each part left out is
 * the element's own.
 */
export interface AnimationEdge {
  /**
   * Its opacity, as a whole percentage: `0` is invisible. Checked as the app runs, in a
   * development build.
   */
  opacity?: Whole
  /**
   * Its size, as a whole percentage of its own: `95` is a little smaller. Checked as the app runs,
   * in a development build.
   */
  scale?: Whole
  /** The side it is a whole element's size away from. */
  side?: 'top' | 'bottom' | 'left' | 'right'
}

/** The mouse pointer shape over an element. */
export type Cursor =
  | 'pointer'
  | 'default'
  | 'text'
  | 'move'
  | 'not-allowed'
  | 'wait'
  | 'progress'
  | 'help'
  | 'crosshair'
  | 'grab'
  | 'grabbing'
  /** Resizing along an axis: `ew` sideways, `ns` up and down, and so on through the diagonals. */
  | 'ew-resize'
  | 'ns-resize'
  | 'nesw-resize'
  | 'nwse-resize'
  | 'col-resize'
  | 'row-resize'
  | 'none'

/** How content fills a box of another shape. */
export type ObjectFit = 'cover' | 'contain' | 'fill' | 'none' | 'scale-down'

/** The style of a list's markers, and whether they sit inside or outside the text. */
export type ListStyle = 'none' | 'disc' | 'decimal' | 'inside' | 'outside'

/** The state of the element a style applies in. */
export type ElementState =
  /** The pointer is over the element. A platform without a pointer applies it while the element is pressed. */
  | 'hover'
  /** The element has focus, by any means. */
  | 'focus'
  /** The element has focus and the user would see a focus ring (keyboard focus). */
  | 'focus-visible'
  /** The element or one of its children has focus. */
  | 'focus-within'
  /** The element is being pressed. */
  | 'active'
  /** The element is a disabled control. */
  | 'disabled'
  /** The element is an enabled control. */
  | 'enabled'
  /** The element is an expanded disclosure (an open details, dialog or popover). */
  | 'open'

/** The state of the group around an element (a card that contains it). */
export type GroupState = 'hover' | 'focus' | 'focus-within' | 'open'

/** The state of the form control before an element (the checkbox or radio it describes). */
export type PeerState = 'checked' | 'focus' | 'focus-visible' | 'disabled'

/**
 * The situation a style applies in. Leave a key out and that condition does not apply.
 * Conditions combine: `{ on: 'hover', from: 'md' }` applies while hovered on screens from
 * the `md` width up.
 *
 * @remarks
 * `on`, `group`, `peer`, `first`, `last`, `from` and `below` apply where an element has
 * states, siblings and a window width. A fixed-size screen (a phone) applies the rules of
 * its own width only. `part` styles what the platform draws for the element: text it draws
 * inside it (a field's placeholder, the selected part of a text), a list item's marker, and a
 * decoration before or after the content (a toggle's knob, a badge's dot). A platform that
 * does not let an app style the first shows the platform's own; one that draws no marker or
 * decoration draws nothing, so an app that targets it gives the element or a child of its own
 * that style.
 */
export interface StyleCondition {
  /** The state of the element itself; with several, all of them at once (`{ on: ['disabled', 'hover'] }`). */
  on?: ElementState | readonly ElementState[]
  /** The state of the group around it. */
  group?: GroupState
  /**
   * The group is the ancestor marked with this name, where groups sit inside one another.
   * Web only, as {@link group}; a platform marks an ancestor by name as it best can.
   */
  name?: string
  /** The state of the form control before it. */
  peer?: PeerState
  /** Only as the first child of its parent. */
  first?: boolean
  /** Only as the last child of its parent. */
  last?: boolean
  /** Only while the user's colour scheme is dark. */
  dark?: boolean
  /** Only while the app is laid out right to left. */
  rtl?: boolean
  /** Only on a printed page. */
  print?: boolean
  /** Only from this screen width up: a step of the theme's scale, or a width of the app's own. */
  from?: ResponsiveBreakpoint | { px: number }
  /** Only below this screen width: a step of the theme's scale, or a width of the app's own. */
  below?: ResponsiveBreakpoint | { px: number }
  /** Only for a part of the element the platform draws for it. */
  part?: 'placeholder' | 'selection' | 'marker' | 'before' | 'after'
  /**
   * Only for each direct child of the element, as a style of the child's own; with a name, only
   * for the children of that kind (`'button'`). Web only: a platform that cannot style one
   * element from another shows the children as they are, so an app that targets it gives each
   * child the style.
   */
  children?: boolean | string
  /**
   * Only for everything inside the element, at any depth, as a style of its own; with a name,
   * only for the elements of that kind (`'button'`, `'h2'`). Web only, as {@link children}.
   */
  descendants?: string
  /** Over any other style of the element that says otherwise, wherever that one comes from. Web only; a platform without an override shows the style an app would show on it. */
  important?: boolean
}

// ============================================================================
// PRIMITIVES
// ============================================================================

/**
 * The style primitives of a ClassMap, and the same primitives under a condition.
 *
 * @remarks
 * Each member returns one style reference, except where noted. Compose several with
 * `cn()`. A member that relies on something the web has and a fixed-size or native
 * platform may lack says what that platform does.
 */
export interface UIClassMapPrimitives {
  // ---- Conditions ----

  /**
   * The same primitives, applying only in the situation described.
   *
   * @example
   * ```tsx
   * cm.when({ on: 'hover' }).textColor('primary')
   * cm.when({ from: 'md' }).gridColumns(2)
   * cm.when({ on: 'disabled' }).opacity(50)
   * ```
   */
  when(condition: StyleCondition): UIClassMapPrimitives

  // ---- Colour ----

  /** The text colour. `alpha` is a percentage, 0 to 100. */
  textColor(color: ThemeColor, alpha?: number): string
  /** The background colour. */
  bgColor(color: ThemeColor, alpha?: number): string
  /** The colour of the border on every side, on one side, or on a pair (`'x'`, `'y'`). `alpha` is a percentage, 0 to 100. */
  borderColor(color: ThemeColor, side?: BorderSide | 'x' | 'y', alpha?: number): string
  /** The colour of the focus ring. Web only; a platform without a ring draws a border in this colour. */
  ringColor(color: ThemeColor, alpha?: number): string
  /** The colour of the focus outline. Web only; a platform without an outline ignores it. */
  outlineColor(color: ThemeColor, alpha?: number): string
  /** The colour of the drop shadow. */
  shadowColor(color: ThemeColor, alpha?: number): string
  /** The colour of the lines between the children of a list. */
  dividerColor(color: ThemeColor, alpha?: number): string
  /** The colour of a line drawn under or through text. */
  decorationColor(color: ThemeColor, alpha?: number): string
  /** The colour a form control takes when it is on (a checkbox's tick, a switch's fill). */
  accentColor(color: ThemeColor): string
  /** The colour of the text cursor in a field. Web only. */
  caretColor(color: ThemeColor): string
  /** The colour an SVG shape is filled with. */
  fillColor(color: ThemeColor): string
  /** An SVG shape is not filled: its line alone shows. */
  fillNone: string
  /** The colour an SVG shape's line is drawn in, and how much of it: `alpha` is a percent of a whole. */
  strokeColor(color: ThemeColor, alpha?: number): string
  /** How thick an SVG shape's line is, in whole pixels. */
  strokeWidth(width: number): string
  /** Where a background gradient starts. Pairs with {@link gradientDirection} and {@link gradientTo}. Web only; a platform without gradients shows the start colour flat. */
  gradientFrom(color: ThemeColor, alpha?: number): string
  /** The colour a background gradient passes through at its middle. Web only. */
  gradientVia(color: ThemeColor, alpha?: number): string
  /** Where a background gradient ends. Web only. */
  gradientTo(color: ThemeColor, alpha?: number): string

  // ---- Layout ----

  /** The kind of box an element forms (e.g. `cm.display('hidden')`, `'flex'`, `'block'`, `'grid'`). `'hidden'` takes no room. */
  display(value: DisplayBox): string
  /** A block box: on a line of its own. */
  displayBlock: string
  /** An inline box that still takes padding and a border. */
  displayInlineBlock: string
  /** No box of its own: its children sit where it would. */
  displayContents: string
  /**
   * Takes no room on screens narrower than the breakpoint; the element keeps its
   * own box from the breakpoint up. Pair with {@link UIClassMapPrimitives.hiddenFrom}
   * to swap a wide-screen surface (a side column) for a phone one (a bottom bar)
   * before any code runs.
   */
  hiddenBelow(breakpoint: ResponsiveBreakpoint): string
  /** Takes no room on screens at or wider than the breakpoint (the phone-only half of the pair). */
  hiddenFrom(breakpoint: ResponsiveBreakpoint): string
  /** The way children stack: a row or a column. */
  flexDirection(value: 'row' | 'row-reverse' | 'col' | 'col-reverse'): string
  /** Whether children that do not fit wrap onto a new line. */
  flexWrap(value: 'wrap' | 'nowrap' | 'wrap-reverse'): string
  /** Where children sit on the cross axis. */
  alignItems(value: AlignItems): string
  /** How children are spread along the main axis. */
  justifyContent(value: JustifyContent): string
  /** Where this element sits on its parent's cross axis. */
  alignSelf(value: 'auto' | 'start' | 'center' | 'end' | 'stretch'): string
  /**
   * How this element grows and shrinks beside its siblings: a share of the free room, or
   * `auto`, `initial`, `none`.
   */
  flexFactor(value: number | 'auto' | 'initial' | 'none'): string
  /** How much a flex child may shrink below its base size, as a whole number: `0` keeps its full width. */
  flexShrink(value: number): string
  /** How much a flex child grows into the free room, as a whole number. `1` when left out; `0` keeps its width. */
  flexGrow(value?: number): string
  /** The room between children, on both axes: a step of the spacing scale, or a number with its unit (`{ px: 1 }`). */
  gap(scale: SpacingScale | Measure): string
  /** The room between rows of children; as {@link gap}. */
  rowGap(scale: SpacingScale | Measure): string
  /** The room between columns of children; as {@link gap}. */
  columnGap(scale: SpacingScale | Measure): string
  /**
   * The room between stacked children, added as a margin on each child after the first.
   * Default is vertical. A negative step pulls the children over one another, so borders meet.
   */
  spaceBetween(scale: SpacingScale | NegativeSpacingScale, axis?: 'vertical' | 'horizontal'): string
  /**
   * The number of equal columns of a grid, from 1 to 12. Web only; a platform without a grid
   * lays the children out as wrapping rows.
   */
  gridColumns(columns: number): string
  /** The number of equal rows of a grid, from 1 to 12. Web only; as {@link gridColumns}. */
  gridRows(rows: number): string
  /**
   * The columns of a grid, track by track: a flexible main column and a fixed side one
   * (`[{ fr: 1 }, { px: 320 }]`). `axis` limits it to rows. Web only; as {@link gridColumns}.
   */
  gridTemplate(tracks: readonly GridTrack[], axis?: 'x' | 'y'): string
  /**
   * The size of the rows a grid adds beyond the ones its template names; `axis` makes it the
   * columns. Web only; as {@link gridColumns}.
   */
  gridAutoTracks(size: GridTrack, axis?: 'x' | 'y'): string
  /**
   * The room between the borders of a table's cells, `value` steps of the spacing scale or a
   * length, where each cell draws its own ({@link tableBorders} `'separate'`). Web only.
   */
  borderSpacing(value: SpacingScale | Measure): string
  /** Whether the borders of a table's cells share one line (`collapse`, the usual) or each cell draws its own with room between. Web only. */
  tableBorders(value: 'collapse' | 'separate'): string
  /**
   * How a scrolling container settles on its children once the user lets go: on one axis or
   * both. Web only; a platform without scroll snapping scrolls freely.
   */
  snapType(axis: SnapAxis): string
  /**
   * Where an element settles against the edge of the scrolling container that snaps to it.
   * Web only; as {@link snapType}.
   */
  snapAlign(edge: SnapAlign): string
  /**
   * Whether a container that snaps must stop at each child (`'mandatory'`) or may pass over
   * several (`'proximity'`, the usual). Web only; as {@link snapType}.
   */
  snapStrictness(value: SnapStrictness): string
  /** How many grid columns an element spans, from 1 to 12. `full` spans them all. Web only. */
  columnSpan(columns: number | 'full'): string
  /** How many grid rows an element spans, from 1 to 12. Web only. */
  rowSpan(rows: number | 'full'): string
  /** The grid column an element starts in. Web only. */
  columnStart(column: number | 'auto'): string
  /** The grid column an element ends in. Web only. */
  columnEnd(column: number | 'auto'): string
  /** Where this element comes among its siblings, whatever the source order. */
  order(value: number | 'first' | 'last' | 'none'): string
  /** Where grid children sit inside their cells, on both axes. Web only. */
  placeItems(value: 'start' | 'center' | 'end' | 'stretch'): string
  /** Where each grid child sits inside its cell, along the row axis, as the child asks for itself. Web only. */
  justifyItems(value: 'start' | 'center' | 'end' | 'stretch'): string
  /** Where this element sits inside its grid cell, along the row axis. Web only. */
  justifySelf(value: 'auto' | 'start' | 'center' | 'end' | 'stretch'): string
  /** Whether the element's width and height take in its border and padding (`'border'`, the usual for controls) or only its content (`'content'`). */
  boxSizing(value: 'border' | 'content'): string
  /**
   * Whether the element is shown: `'hidden'` keeps its room in the layout, unlike
   * {@link display} `'hidden'`, which takes none. Web only; a platform without an invisible
   * element that keeps its room leaves an empty space of the same size.
   */
  visibility(value: 'visible' | 'hidden' | 'collapse'): string
  /**
   * Whether a scrolling element glides to where the user sends it (`'smooth'`) or jumps
   * (`'auto'`). Web only; a platform that always glides shows `'auto'` gliding.
   */
  scrollBehavior(value: 'auto' | 'smooth'): string
  /** No scrollbar is drawn on a scrolling element, while it still scrolls. */
  hideScrollbar: string

  // ---- Spacing ----

  /**
   * The padding or margin of one property at one step of the spacing scale.
   *
   * @example
   * ```tsx
   * cm.sp('p', 3) // padding on every side
   * cm.sp('pr', 2) // padding on the right
   * cm.sp('mb', { px: -1 }) // a margin of one pixel the other way
   * cm.sp('pb', { safeArea: 'bottom' }) // the room a device keeps clear below
   * ```
   */
  sp(property: SpacingProperty, scale: SpacingScale | Measure | SafeAreaInset): string
  /**
   * A margin at one step of the spacing scale. A negative step pulls the element
   * past its parent's edge; `'auto'` gives it the free room. `'ms'` and `'me'` are the sides as
   * the text's direction reads them: where it reads right to left, they swap.
   */
  sp(
    property: 'm' | 'mx' | 'my' | 'mt' | 'mb' | 'ml' | 'mr' | 'ms' | 'me',
    scale: SpacingScale | NegativeSpacingScale | Measure | SafeAreaInset | 'auto',
  ): string
  /**
   * A style object resolved from several spacing values, for the `style` prop. A
   * style object does not depend on class order, so it settles any conflict.
   * More specific sides override less specific ones (`pr` overrides `px` overrides `p`).
   */
  sp(overrides: SpacingOverrides): Record<string, string>
  /** A column whose children stack with one step of room between them. */
  stack(scale: SpacingScale): string
  /** Horizontal auto margins, which centre the element. */
  mxAuto: string

  // ---- Size ----

  /** The element's width (e.g. `'full'`, `'auto'`, `'fit'`, `'1/2'`, spacing step, or `{ px }` / `{ rem }`). */
  w(value: WidthValue | Length | number): string
  /** The element's height (e.g. `'full'`, `'auto'`, `'screen'`, spacing step, or `{ px }` / `{ rem }`). */
  h(value: HeightValue | Length | number): string
  /** The smallest height the element may take (a number is a spacing step). */
  minH(value: HeightValue | Length | number): string
  /**
   * The smallest width the element may take (a number is a spacing step). `0` lets a
   * flex child shrink below its content width so its text can truncate.
   */
  minW(value: WidthValue | Length | number): string
  /** The largest width the element may take. */
  maxW(value: MaxWidthScale | Length): string
  /** The largest height the element may take. `auto` is not a limit, so it is not a value here. */
  maxH(value: Exclude<HeightValue, 'auto'> | Length | 'none'): string
  /** A flex child that never shrinks below its content width. */
  shrink0: string
  /** The width a flex child starts from before it grows or shrinks. */
  flexBasis(value: Length | 'auto'): string
  /** The ratio of width to height the element keeps: a number (`1.5`), or a pair `[width, height]`. Web only. */
  aspectRatio(value: 'auto' | 'square' | 'video' | number | readonly [number, number]): string

  // ---- Position ----

  /** How the element is placed in its parent's flow. */
  position(value: 'static' | 'relative' | 'absolute' | 'fixed' | 'sticky'): string
  /**
   * How far the element sits from one edge of its parent. A negative value moves it the
   * other way.
   */
  offset(side: BorderSide | 'start' | 'end', value: SignedLength | 'auto'): string
  /** How far the element sits from every edge of its parent. `axis` limits it to two opposite edges. */
  inset(value: SignedLength | 'auto', axis?: 'x' | 'y'): string
  /** The stacking order above siblings, as a whole number. A negative value goes below them. */
  zIndex(value: number): string
  /** The element fills its parent, touching every edge. */
  inset0: string
  /**
   * Room left around the element when a scrolling container scrolls it into view: the height
   * of a sticky header it would otherwise slide under. `side` limits it to one side or a pair.
   */
  scrollMargin(scale: SpacingScale | Measure, side?: BorderSide | 'x' | 'y'): string

  // ---- Typography ----

  /** The size of the text: a step of the type scale, or a length with its unit (`{ px: 13 }`). */
  textSize(size: TextScale | Measure): string
  /** How heavy the letters are: a step of the scale, or a number from 1 to 1000 (`200`). */
  fontWeight(weight: FontWeightScale | number): string
  /** The font family: one the standard theme provides, or one the app declares in {@link AppFonts}. */
  fontFamily(family: FontFamily | keyof AppFonts): string
  /** How tightly letters sit together, or a length such as `{ em: 0.2 }`. */
  letterSpacing(value: LetterSpacing | { em: number }): string
  /** How much room a line of text gets: a named size, a spacing step, a multiple of the text size, or a length. */
  lineHeight(value: LineHeight | Measure): string
  /** How a line of text sits in its box. */
  textAlign(value: TextAlign): string
  /** How text is capitalised. */
  textTransform(value: TextTransform): string
  /** A line drawn through or under text. */
  textDecoration(value: TextDecoration): string
  /** How far, in whole pixels, below the text its underline sits. */
  underlineOffset(pixels: number): string
  /** How thick the line under or through text is: whole pixels, or a length. */
  decorationThickness(value: number | Measure): string
  /** How spaces and line breaks in text are kept. */
  whiteSpace(value: WhiteSpace): string
  /** Where a long word may be cut to fit its line (use `cm.wordBreak('words')` to wrap long words). */
  wordBreak(value: WordBreak): string
  /** The most lines of text shown, from 1 to 12; the last gets an ellipsis. */
  lineClamp(lines: number): string
  /** Static string token (`cm.textTruncate`): one line of text cut with an ellipsis on overflow. */
  textTruncate: string
  /** Digits as wide as each other, so columns of numbers line up. */
  tabularNumbers: string
  /** Smoother letter edges on light text on a dark background, and the reverse. Web only. */
  antialiased: string
  /**
   * How an inline element sits against the text around it, or by what length it is raised
   * (`{ px: -3 }` lowers it by three pixels).
   */
  verticalAlign(
    value: 'baseline' | 'top' | 'middle' | 'bottom' | 'text-top' | 'text-bottom' | Measure,
  ): string
  /** The element's text is upright, whatever it inherits. */
  notItalic: string
  /**
   * How lines of a paragraph are made even: `balance` splits a short heading evenly over its
   * lines, `pretty` keeps a word's end from a line of its own. Platforms without each show the
   * text as it wraps.
   */
  textWrap(value: 'wrap' | 'nowrap' | 'balance' | 'pretty'): string
  /**
   * What a decoration drawn before or after the element's content shows: usually nothing
   * (`''`, which makes the decoration exist at all), sometimes a character. Web only; as
   * `part: 'before'` and `part: 'after'` of {@link UIClassMapPrimitives.when}.
   */
  content(text: string | 'none'): string

  // ---- Surfaces ----

  /** The roundness of the corners, or of one corner or side. */
  cornerRadius(value: CornerRadius | Measure, corners?: Corners): string
  /**
   * The roundness of each corner on its own, for a shape the radius scale does not draw: a speech
   * bubble with one small corner. A corner left out is square.
   *
   * @example
   * ```tsx
   * cm.cornerRadii({ 'top-left': { px: 4 }, 'top-right': { px: 16 }, 'bottom-right': { px: 16 }, 'bottom-left': { px: 16 } })
   * ```
   */
  cornerRadii(radii: Partial<Record<Corner, Measure>>): string
  /** Every corner is a full curve: a circle on a square, a pill on a row. */
  roundedFull: string
  /**
   * The thickness of the border in whole pixels or as a length (`{ px: 1.5 }`), on every side or
   * only on `side`. The theme's default width when `width` is left out; `0` removes the border.
   *
   * @example
   * ```tsx
   * cm.borderWidth() // the theme's border on every side
   * cm.borderWidth(0) // no border
   * cm.borderWidth(2, 'bottom') // a 2 px line under the element only
   * ```
   */
  borderWidth(width?: number | Measure, side?: BorderSide | 'x' | 'y'): string
  /** How the border is drawn. */
  borderStyle(value: 'solid' | 'dashed' | 'dotted' | 'double' | 'hidden' | 'none'): string
  /** Lines between the children of a column or a row, the theme's width (1 px) or `width` pixels. Colour comes from {@link dividerColor}. Web only; a platform without them shows no lines. */
  divider(axis: 'x' | 'y', width?: number): string
  /**
   * The shadow under the element: scale (`'none'`, `'xs'..'2xl'`, `'inner'`; use `cm.shadow('none')`
   * to remove shadow), blur length, or explicit {@link BoxShadow}(s).
   */
  shadow(value?: ShadowSize | Measure | BoxShadow | readonly BoxShadow[]): string
  /** A shadow behind the element's own shape (its letters, an icon). Web only. */
  dropShadow(value?: DropShadowSize): string
  /** A ring just outside the border, `width` whole pixels thick (1 when left out), or a length. Web only; a platform without a ring draws a border. */
  ring(width?: number | Measure): string
  /** The ring is drawn inside the border's edge instead of outside it. Web only. */
  ringInset: string
  /** A gap, `width` whole pixels wide, in the parent's background colour between the border and the ring. Web only. */
  ringOffset(width: number): string
  /** The colour of that gap. Web only. */
  ringOffsetColor(color: ThemeColor): string
  /** An outline around the element, `value` whole pixels thick (1 when left out) or a length; `none` removes the platform's own. Web only. */
  outline(value?: number | Measure | 'none' | 'hidden'): string
  /** How the outline is drawn, where there is one ({@link outline} gives its width, and `'none'` removes it). Web only. */
  outlineStyle(value: 'solid' | 'dashed' | 'dotted' | 'double'): string
  /** A gap, `width` whole pixels wide, between the border and the outline; a negative value puts the outline inside. Web only. */
  outlineOffset(width: number): string
  /**
   * How solid the element is, as a whole percentage: `0` is invisible, `50` is half. A
   * fraction written as a literal does not compile (`0.5` would be a twentieth of a percent).
   */
  opacity(percent: Whole): string
  /** How the element's colours mix with what is behind it. Web only; a platform without blend modes shows it plain. */
  mixBlend(value: 'normal' | 'multiply' | 'screen' | 'overlay' | 'darken' | 'lighten'): string
  /** Keeps the element's blending inside its own group. Web only. */
  isolate: string
  /** What happens to content that does not fit. `axis` limits it to one axis. */
  overflow(value: Overflow, axis?: 'x' | 'y'): string

  // ---- Background ----

  /**
   * The direction a background gradient runs, by compass point: `t` runs upwards to the top,
   * `br` runs to the bottom right. Web only; a platform without gradients shows the start
   * colour flat.
   */
  gradientDirection(value: GradientDirection): string
  /** Whether the background shows behind the border, the padding, the content, or only inside the letters. Web only. */
  bgClip(value: 'border' | 'padding' | 'content' | 'text'): string
  /** How a background image is scaled to the box. */
  bgSize(value: 'auto' | 'cover' | 'contain'): string
  /** How a background image repeats. */
  bgRepeat(value: 'repeat' | 'no-repeat' | 'repeat-x' | 'repeat-y'): string
  /** Which part of a background image stays in view. Web only. */
  bgPosition(
    value:
      | 'center'
      | 'top'
      | 'bottom'
      | 'left'
      | 'right'
      | 'top-left'
      | 'top-right'
      | 'bottom-left'
      | 'bottom-right',
  ): string
  /** Whether a background image scrolls with the page or stays fixed. Web only. */
  bgAttachment(value: 'fixed' | 'local' | 'scroll'): string
  /**
   * A background that blends from one colour to another along a line, stop by stop. A platform
   * without gradients shows the first stop's colour flat.
   */
  bgGradient(gradient: LinearGradient): string
  /** A picture shown behind the element, from its address; it repeats and is cut to the element unless {@link bgRepeat}, {@link bgSize} and {@link bgPosition} say otherwise. */
  bgImage(url: string): string
  /**
   * A style the app defines by this name, for an effect no primitive expresses: on the web a
   * rule of its stylesheet. `name` is one the app declares in {@link AppStyles}; an app built
   * for another platform implements the same name there.
   */
  appStyle(name: keyof AppStyles): string

  // ---- Effects ----

  /** Blurs the element itself: a step of the blur scale (the theme's default when left out), or a length (its radius). Web only; a platform without it shows the element sharp. */
  blur(value?: BlurSize | Measure): string
  /** Blurs what is behind the element. Web only; a platform without it shows the background sharp, so give the element a solid colour too. */
  backdropBlur(value?: BlurSize | Measure): string
  /** Brightens (`percent` above 100) or dims the element, by a whole percentage. Web only. */
  brightness(percent: Whole): string
  /** Removes `percent` of the element's colour, as a whole percentage: `100` (the whole) when left out, `50` half. Web only. */
  grayscale(percent?: Whole): string
  /** Swaps the element's light and dark colours. Web only. */
  invert: string

  // ---- Motion ----

  /** Animates changes of one property (or of all of them). Platforms without transitions change at once. */
  transition(value?: TransitionKind): string
  /** How long a transition takes, in whole milliseconds. */
  duration(milliseconds: number): string
  /** The timing curve of a transition. */
  ease(value: Ease): string
  /** A named animation: a spinner's `spin`, a skeleton's `pulse`, a live dot's `ping`, a `bounce`. Web only; a platform without it shows the element still. */
  animation(value: Animation): string
  /**
   * An element coming into view: in a short moment it moves from the state given to the one it has.
   *
   * @example
   * ```tsx
   * cm.enter() // the theme's own entrance
   * cm.enter({ opacity: 0, side: 'bottom' }) // fading in while rising a whole element's height
   * ```
   *
   * Web only; a platform without it shows the element as it is.
   */
  enter(edge?: AnimationEdge): string
  /**
   * An element going out of view: in a short moment it moves from the state it has to the one given,
   * and stays there. Web only; a platform without it shows the element as it is.
   */
  exit(edge?: AnimationEdge): string
  /** Scales the element by a whole percentage of its size (`110` is 10% larger), or by a ratio (`{ ratio: 0.98 }` is 2% smaller). */
  scale(value: number | { ratio: number }): string
  /** Turns the element by a whole number of degrees, about the axis that faces the viewer. */
  rotate(degrees: number): string
  /** Turns the element by a whole number of degrees about the line it reads along (a card flipping away at the top). */
  rotateX(degrees: number): string
  /** Turns the element by a whole number of degrees about the line it stacks along (a card flipping away at the side). */
  rotateY(degrees: number): string
  /** Leans the element sideways by a whole number of degrees. Web only; a platform without a skew shows it upright. */
  skewX(degrees: number): string
  /** Leans the element up or down by a whole number of degrees. Web only; as {@link skewX}. */
  skewY(degrees: number): string
  /**
   * The element's turned children keep their depth, so one turned away is seen from behind
   * inside it. Web only; a platform that flattens turned children shows them flat.
   */
  preserve3d: string
  /** Moves the element sideways from where the layout puts it. */
  translateX(value: SignedLength): string
  /** Moves the element up or down from where the layout puts it. */
  translateY(value: SignedLength): string
  /** The point the element scales or turns around. */
  transformOrigin(
    value:
      | 'center'
      | 'top'
      | 'bottom'
      | 'left'
      | 'right'
      | 'top-left'
      | 'top-right'
      | 'bottom-left'
      | 'bottom-right',
  ): string

  // ---- Interaction ----

  /** The mouse pointer shape over the element. */
  cursor(value: Cursor): string
  /** A hand pointer, for anything clickable. */
  cursorPointer: string
  /** `none` lets touches and clicks pass through the element to what is behind it. */
  pointerEvents(value: 'none' | 'auto'): string
  /** The element receives pointer and touch events again inside a parent that turned them off. */
  pointerEventsAuto: string
  /** Whether the element's text can be selected. */
  userSelect(value: 'none' | 'text' | 'all' | 'auto'): string
  /** How the page reacts to a touch gesture on the element. */
  touchAction(value: 'none' | 'auto' | 'pan-x' | 'pan-y' | 'manipulation'): string
  /** Whether the user can drag the corner of a field to resize it. Web only. */
  resize(value: 'none' | 'x' | 'y' | 'both'): string
  /** Removes the platform's own styling of a control, so the element's styles show alone. */
  appearance: string
  /** How an image or video fills a box of another shape. */
  objectFit(value: ObjectFit): string
  /** An image or video fills its box, cropped, keeping its shape. */
  objectCover: string
  /** Which part of an image or video stays in view. */
  objectPosition(
    value:
      | 'center'
      | 'top'
      | 'bottom'
      | 'left'
      | 'right'
      | 'top-left'
      | 'top-right'
      | 'bottom-left'
      | 'bottom-right',
  ): string
  /** The style of a list's markers, and whether they sit inside or outside the text. */
  listStyle(value: ListStyle): string
}
