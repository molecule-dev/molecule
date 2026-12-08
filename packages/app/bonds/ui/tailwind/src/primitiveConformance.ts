/**
 * Holds the table to the interface before anything runs: the compiler checks this file with the
 * rest of the package.
 *
 * @remarks
 * For every primitive, the values its entry in {@link PRIMITIVE_SPECS} accepts are exactly the
 * values its parameters in `UIClassMapPrimitives` accept. Every list of names the table reads,
 * the spacing steps, the fractions, the theme colours and the names a condition takes, is the
 * one the interface names.
 *
 * The bug this prevents is a keyword the types accept that the class cannot write: the call
 * gives nothing and the element has no style. A build error here names the primitive, or the
 * value a list is missing; make the other side match it.
 *
 * @module
 */

import type {
  AppColors,
  AppFonts,
  BoxShadow,
  Corner,
  CssColorVariable,
  Fraction,
  GridTrack,
  Length,
  LinearGradient,
  Measure,
  NegativeSpacingScale,
  SignedLength,
  SpacingScale,
  TailwindArbitraryBracket,
  ThemeColor,
  UIClassMapPrimitives,
  Whole,
} from '@molecule/app-ui'

import type {
  COLOR_NAMES,
  CONDITION_VALUES,
  ConditionValue,
  EnumArg,
  FRACTION_NAMES,
  OneArg,
  OptionalArg,
  PRIMITIVE_SPECS,
  SideArg,
  SPACING_STEP_NAMES,
} from './primitiveSpecs.js'

/** `true` while nothing is missing; otherwise what is, for the build error to name. */
type Check<Missing> = [Missing] extends [never] ? true : Missing

// ---- The lists ----

/** The spacing steps of the interface that the table does not write. */
type SpacingStepMissing = Exclude<`${SpacingScale}`, (typeof SPACING_STEP_NAMES)[number]>
/** The fractions of the interface that the table does not write. */
type FractionMissing = Exclude<Fraction, (typeof FRACTION_NAMES)[number]>
/**
 * The colours the interface names that the table does not write by name. A colour read from a
 * CSS variable is not a name, and a colour an app adds is the app's to declare.
 */
type ColourMissing = Exclude<
  ThemeColor,
  CssColorVariable | keyof AppColors | (typeof COLOR_NAMES)[number]
>
/** The names a condition key takes in the interface that the table does not read. */
type ConditionMissing = {
  [Key in keyof typeof CONDITION_VALUES]: Exclude<
    ConditionValue<Key>,
    (typeof CONDITION_VALUES)[Key][number]
  >
}[keyof typeof CONDITION_VALUES]

const spacingSteps: Check<SpacingStepMissing> = true
const fractions: Check<FractionMissing> = true
const colours: Check<ColourMissing> = true
const conditions: Check<ConditionMissing> = true

// ---- The parameters of each primitive ----

/** The values of the kinds of argument that take one shape of value. */
interface KindValues {
  readonly spacing: SpacingScale
  readonly signedSpacing: SpacingScale | NegativeSpacingScale
  readonly signedLength: SignedLength
  readonly measure: Measure
  readonly color: ThemeColor
  readonly ratio: readonly [number, number]
  readonly bracketNumber: { ratio: number }
  readonly em: { em: number }
  readonly integer: number
  readonly signedInteger: number
  readonly number: number
  readonly alpha: number
  readonly count: number
  readonly percent: Whole
  readonly bracket: number
  readonly fr: { fr: number }
  readonly track: GridTrack
  readonly tracks: readonly GridTrack[]
  readonly quoted: string
  readonly url: string
  readonly font: keyof AppFonts
  readonly boxShadow: BoxShadow | readonly BoxShadow[]
  readonly gradient: LinearGradient
  readonly radii: Partial<Record<Corner, Measure>>
}

/** Whether an argument's type has a property, and with it the list of names it gives. */
type KeywordsOf<Arg> = Arg extends { readonly keywords?: infer Names extends readonly string[] }
  ? Names[number]
  : never

/** The values a `length` argument accepts: a length, and what its flags and keywords add. */
type LengthValues<Arg extends { readonly kind: 'length' }> =
  | Length
  | (Arg extends { readonly brackets: true } ? TailwindArbitraryBracket : never)
  | KeywordsOf<Arg>
  | (Arg extends { readonly anyNumber: true } ? number : never)

/** The values one kind of argument accepts. */
type ValuesOf<Arg> = Arg extends EnumArg
  ? keyof Arg['options']
  : Arg extends SideArg
    ? keyof Arg['options']
    : Arg extends OneArg
      ? ValuesOf<Arg['of'][number]>
      : Arg extends { readonly kind: 'length' }
        ? LengthValues<Arg>
        : Arg extends { readonly kind: keyof KindValues }
          ? KindValues[Arg['kind']]
          : never

/**
 * The values each of an entry's arguments accepts, as a parameter list: an argument the entry
 * marks optional is an optional parameter, as the interface has it.
 */
type EntryParameters<Args extends readonly unknown[]> = Args extends readonly [
  ...infer Before,
  infer Last,
]
  ? Last extends OptionalArg
    ? [...EntryParameters<Before>, ValuesOf<Last>?]
    : [...EntryParameters<Before>, ValuesOf<Last>]
  : []

/** The parameters of one primitive, as the interface declares them. */
type InterfaceParameters<Primitive extends keyof typeof PRIMITIVE_SPECS> =
  UIClassMapPrimitives[Primitive] extends (...args: infer Declared) => unknown ? Declared : never

/**
 * One primitive when its entry and its parameters accept different values, `never` when they
 * agree. Each side must be assignable to the other, so a keyword on one side only is a
 * disagreement. A member that is one class takes no parameter, so there is nothing to compare.
 */
type Disagreement<Primitive extends keyof typeof PRIMITIVE_SPECS> =
  UIClassMapPrimitives[Primitive] extends (...args: never[]) => unknown
    ? InterfaceParameters<Primitive> extends EntryParameters<
        (typeof PRIMITIVE_SPECS)[Primitive]['args']
      >
      ? EntryParameters<
          (typeof PRIMITIVE_SPECS)[Primitive]['args']
        > extends InterfaceParameters<Primitive>
        ? never
        : Primitive
      : Primitive
    : never

// The primitives that disagree, written out rather than through a name, so that a build error
// lists them.
const parameters: Check<
  {
    [Primitive in keyof typeof PRIMITIVE_SPECS]: Disagreement<Primitive>
  }[keyof typeof PRIMITIVE_SPECS]
> = true

/** What this file checks. Each is `true`; the build stops before this exists if one is not. */
export const conformance = { spacingSteps, fractions, colours, conditions, parameters } as const
