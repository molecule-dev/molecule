/**
 * The classes an app's own class-map calls produce, read out of its source for the build.
 *
 * @remarks
 * Tailwind writes CSS only for class names it finds written out in the files it scans, and
 * `cm.sp('px', 4)` does not contain `px-4`. A build so reads the app's calls and hands Tailwind
 * the classes they return. `@molecule/app-vite-config-default` does it for every Vite app; a
 * build with another tool calls {@link classesUsedIn} for each source file.
 *
 * What is read: a call on the map or on the view `when(...)` returns (`cm.surface`,
 * `cm.sp('px', 4)`, `cm.when({ on: 'hover' }).bgColor('surface-container')`) through any name
 * the map was given (`getClassMap()`, `classMap`, a `UIClassMap`), in TypeScript and JavaScript,
 * in a `.vue` or `.svelte` file's script and template, and in an Angular component's inline or
 * `.html` template. A compiled package's `.d.ts` still names the parameters its JavaScript
 * lost the type of.
 *
 * A value the call does not write out (a prop, a state, a constant from another file) stands for
 * every value the member takes, when those can be listed: every option, colour, spacing step and
 * breakpoint. A value with no list (a number, a pixel measure) is reported in `unseen` with its
 * position: its class would have no CSS, so the build stops there.
 *
 * The caller passes the TypeScript module to parse with.
 *
 * @example
 * ```ts
 * import ts from 'typescript'
 * import { classMap, classesUsedIn } from '@molecule/app-ui-tailwind'
 *
 * const source = "const cm = getClassMap()\ncm.cn(cm.surface, cm.sp('p', 4), cm.gap(gap))"
 * const used = classesUsedIn('Card.tsx', source, { typescript: ts, classMap })
 * used.classes // ['bg-surface', 'p-4', 'gap-0', 'gap-0.5', 'gap-1', … , 'gap-96']
 * ```
 *
 * @module
 */

import type * as TypeScript from 'typescript'

import type { StyleCondition, UIClassMap, UIClassMapPrimitives } from '@molecule/app-ui'

import { type AppNames, argDomain, type PrimitiveName, shownValue } from './primitives.js'
import {
  type ArgSpec,
  CONDITION_VALUES,
  MARGIN_PROPERTIES,
  PADDING_PROPERTIES,
  PRIMITIVE_SPECS,
} from './primitiveSpecs.js'

/** The TypeScript module. The caller passes it: this package parses with it and does not depend on it. */
export type TypeScriptApi = typeof TypeScript

/** A place in a file, as an editor shows it: both one-based. */
export interface SourcePosition {
  readonly line: number
  readonly column: number
}

/** A call on the class map that the build read, and where it is. */
export interface ClassMapCall extends SourcePosition {
  /** The member the call ends in: `sp` in `cm.when({ on: 'hover' }).sp('px', 4)`. */
  readonly member: string
  /** The call as written. */
  readonly written: string
}

/** A call with a value the build cannot see, so its class would have no CSS. */
export interface UnseenValue extends SourcePosition {
  /** The call as written. */
  readonly written: string
  /** What to write instead. */
  readonly fix: string
}

/** What the class-map calls of one source file produce. */
export interface UsedClasses {
  /** Every class the calls return, each once. */
  readonly classes: readonly string[]
  /** The calls that were read. */
  readonly calls: readonly ClassMapCall[]
  /** The calls with a value the build cannot see. */
  readonly unseen: readonly UnseenValue[]
}

/** What {@link classesUsedIn} reads a file with. */
export interface UsedClassesOptions {
  /** The TypeScript module to parse with. */
  readonly typescript: TypeScriptApi
  /** The class map the app is wired to. */
  readonly classMap: UIClassMap
  /** The `.d.ts` beside a compiled JavaScript file: its types name the parameters the JavaScript lost. */
  readonly declarations?: string
  /**
   * What the app declares beside the theme, as `src/app-colors.d.ts`, `src/app-fonts.d.ts` and
   * `src/app-styles.d.ts` declare them ({@link appNamesIn} reads them). A colour, a family or a
   * style the call does not write out stands for the declared ones too; a style the app defines
   * is read only from what it declares.
   */
  readonly app?: AppNames
}

type Node = TypeScript.Node
type Expression = TypeScript.Expression
type SourceFile = TypeScript.SourceFile

/** An argument as the call writes it: a value the build can read, a choice between two, or one it cannot. */
type Argument =
  | {
      readonly kind: 'value'
      readonly value: string | number | boolean | null | undefined
    }
  | { readonly kind: 'list'; readonly items: readonly Argument[] }
  | { readonly kind: 'object'; readonly entries: readonly (readonly [string, Argument])[] }
  | { readonly kind: 'choice'; readonly of: readonly Argument[] }
  | { readonly kind: 'unknown' }

const UNKNOWN: Argument = { kind: 'unknown' }

/** A class-map call as the reader found it. */
interface ReadCall {
  readonly member: string
  readonly args: readonly Argument[]
  /** What the `when(...)` calls in front of the member were given, outermost first. */
  readonly conditions: readonly Argument[]
  /** Where the call starts in the file: a zero-based offset. */
  readonly offset: number
  readonly written: string
}

/** One expression of a template, by where its text is in the file. */
interface Container {
  readonly start: number
  readonly end: number
  /** It is the value of an attribute named for classes (`:class="…"`, `[class]="…"`, Svelte's `class={…}`). */
  readonly classBinding: boolean
}

/** Several lists of values; `null` when one value cannot be seen. */
type Values = readonly (readonly unknown[])[] | null

/**
 * The most values one call may stand for: a colour not written out, under a condition that is
 * not either, with every colour the table names (314) and every state (8).
 */
const MAX_VALUES = 4096

const BREAKPOINTS: ArgSpec = { kind: 'enum', options: { sm: 'sm', md: 'md', lg: 'lg', xl: 'xl' } }
/** What the members written by hand take; the table has no entry for them. */
const WRITTEN_BY_HAND: Readonly<Record<string, readonly ArgSpec[]>> = {
  sp: [
    {
      kind: 'enum',
      options: Object.fromEntries(
        [...PADDING_PROPERTIES, ...MARGIN_PROPERTIES].map((name) => [name, name]),
      ),
    },
    {
      kind: 'one',
      of: [
        { kind: 'spacing' },
        { kind: 'signedSpacing' },
        { kind: 'measure' },
        { kind: 'enum', options: { auto: 'auto' } },
      ],
    },
  ],
  stack: [{ kind: 'spacing' }],
  hiddenBelow: [BREAKPOINTS],
  hiddenFrom: [BREAKPOINTS],
  hideScrollbar: [],
  // An edge is one object whose parts are no list a call can stand for: written out, it is read
  // as it is; held in a variable, it is reported with the call that shows how it is written.
  enter: [],
  exit: [],
}
/** A call that shows how each is written. */
const WRITTEN_EXAMPLE: Readonly<Record<string, string>> = {
  sp: "sp('px', 4)",
  stack: 'stack(4)',
  hiddenBelow: "hiddenBelow('md')",
  hiddenFrom: "hiddenFrom('md')",
  hideScrollbar: 'hideScrollbar',
  enter: "enter({ opacity: 0, scale: 95, side: 'bottom' })",
  exit: "exit({ opacity: 0, side: 'right' })",
}
/**
 * What each key of a condition takes; the switches take `true` or `false`. A name of a group, a
 * tag of an element and a width of the app's own are the app's to write out.
 */
const CONDITION_DOMAIN: Readonly<Record<string, readonly (string | boolean)[]>> = {
  ...CONDITION_VALUES,
  first: [true, false],
  last: [true, false],
  dark: [true, false],
  rtl: [true, false],
  print: [true, false],
  children: [true, false],
  important: [true, false],
}
const SCRIPT = /<script\b[^>]*>([\s\S]*?)<\/script>/g

const unwrap = (ts: TypeScriptApi, node: Node): Node =>
  ts.isParenthesizedExpression(node) ? unwrap(ts, node.expression) : node

/** A name as a pattern: `$` is the only character a name may have that a pattern reads. */
const escape = (name: string): string => name.replace(/\$/g, '\\$')

const isGetClassMap = (ts: TypeScriptApi, node: Node): boolean =>
  (ts.isIdentifier(node) && node.text === 'getClassMap') ||
  (ts.isPropertyAccessExpression(node) && node.name.text === 'getClassMap')

/** A place in a file, from a zero-based offset. */
function at(text: string, offset: number): SourcePosition {
  const before = text.slice(0, offset)
  return { line: before.split('\n').length, column: offset - before.lastIndexOf('\n') }
}

/** Writes a value the way a call does: `'md'`, `4`, `{ px: 10 }`, `[4, 3]`. */
function show(value: unknown): string {
  if (typeof value === 'string') return `'${value}'`
  if (Array.isArray(value)) return `[${value.map(show).join(', ')}]`
  if (value !== null && typeof value === 'object') {
    return `{ ${Object.entries(value)
      .map(([key, entry]) => `${key}: ${show(entry)}`)
      .join(', ')} }`
  }
  return String(value)
}

/** A value that shows how an argument of this kind is written; none when an optional one is left out. */
function exampleValue(spec: ArgSpec, omitted: boolean): unknown {
  if (omitted && 'optional' in spec) return undefined
  if (spec.kind === 'length') return 'full'
  if (spec.kind === 'color') return 'primary'
  return shownValue(spec)
}

/**
 * The call that shows what a member takes: `cornerRadius({ px: 10 }, 'top')`.
 *
 * @param member - The member.
 * @param specs - What its arguments take.
 * @param missing - The argument the build cannot see, or `-1`: an optional argument after it is left out.
 * @returns The call, written as an editor shows it.
 */
function exampleOf(member: string, specs: readonly ArgSpec[], missing = -1): string {
  if (WRITTEN_EXAMPLE[member]) return `cm.${WRITTEN_EXAMPLE[member]}`
  const values = specs
    .map((spec, index) => exampleValue(spec, index > missing))
    .filter((value) => value !== undefined)
  return `cm.${member}(${values.map(show).join(', ')})`
}

/** Reads the class-map calls out of a file: the names the map goes by, then every use through them. */
class Reader {
  /** Names the map is known under. */
  private readonly names = new Set<string>()
  /** Methods that return the map: an Angular component's `cm(): UIClassMap`. */
  private readonly getters = new Set<string>()
  /** The names `getClassMap` was imported under. */
  private readonly factories = new Set<string>()
  /** The namespaces `@molecule/app-ui` was imported under. */
  private readonly namespaces = new Set<string>()
  /** A name for the map under one condition: what its `when(...)` was given. */
  private readonly views = new Map<string, Expression>()
  /** A member taken out of the map: the member its name stands for. */
  private readonly members = new Map<string, string>()
  /** Initializers a call may pass by name: a constant, an enum member. */
  private readonly constants = new Map<string, Expression>()
  /** Names the file also gives to something else (a parameter), so a constant of that name is not followed. */
  private readonly shared = new Set<string>()
  /** CSS-variable colour literals (`{ var: '--…', fallback?: '…' }`) written anywhere in the file. */
  private readonly cssVars = new Map<string, { var: string; fallback?: string }>()
  private readonly calls = new Map<number, ReadCall>()

  constructor(
    private readonly ts: TypeScriptApi,
    /** The members of the map: a class binding may name one through a name this file does not declare. */
    private readonly membersOfMap: ReadonlySet<string>,
  ) {}

  /** The calls read so far, in the order of the file. */
  get found(): readonly ReadCall[] {
    return [...this.calls.values()]
  }

  /** CSS-variable colour objects seen anywhere in the file, for dynamic colour arguments. */
  get varColors(): readonly { var: string; fallback?: string }[] {
    return [...this.cssVars.values()]
  }

  /**
   * Reads a piece of the file as TypeScript.
   *
   * @param code - The piece's text.
   * @param offset - Where the piece starts in the file.
   * @param fileName - The file's name.
   * @param kind - How the text parses: TypeScript, TSX, JavaScript.
   * @param classBindings - Whether a member's name alone marks a use, as in a class binding.
   */
  read(
    code: string,
    offset: number,
    fileName: string,
    kind: TypeScript.ScriptKind,
    classBindings: boolean,
  ): void {
    const ts = this.ts
    const file = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, kind)
    // Twice: a name given to the map through a name declared after it.
    for (let pass = 0; pass < 2; pass++) {
      const declare = (node: Node): void => {
        this.declare(node, file)
        ts.forEachChild(node, declare)
      }
      declare(file)
    }
    const use = (node: Node): void => {
      if (ts.isObjectLiteralExpression(node)) this.recordCssVar(node)
      this.use(node, file, offset, classBindings)
      ts.forEachChild(node, use)
    }
    use(file)
  }

  /** Records a `{ var: '--…', fallback?: '…' }` literal so opaque colour variables in the same file include it. */
  private recordCssVar(node: TypeScript.ObjectLiteralExpression): void {
    const ts = this.ts
    let varName: string | undefined
    let fallback: string | undefined
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property)) return
      const key = property.name
      const name = ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : ''
      if (name === 'var' && ts.isStringLiteral(property.initializer)) {
        varName = property.initializer.text
      } else if (name === 'fallback' && ts.isStringLiteral(property.initializer)) {
        fallback = property.initializer.text
      } else {
        return
      }
    }
    if (!varName || !varName.startsWith('--')) return
    const entry = fallback !== undefined ? { var: varName, fallback } : { var: varName }
    this.cssVars.set(`${varName}\0${fallback ?? ''}`, entry)
  }

  /**
   * Reads a template: each expression between braces, and each attribute value that names the map or binds classes.
   *
   * @param markup - The template's text.
   * @param base - Where the markup starts in the file.
   * @param fileName - The file's name.
   */
  readTemplate(markup: string, base: number, fileName: string): void {
    const mention = this.mention()
    for (const container of containers(markup)) {
      const code = markup.slice(container.start, container.end)
      // The head of a Svelte block (`{#each …}`, `{:else}`) is control flow, not an expression.
      if (/^\s*[#:]/.test(code)) continue
      // An expression that does not name the map has nothing to read; a class binding may name a member alone.
      if (!container.classBinding && mention?.test(code) !== true) continue
      // Svelte's `{@const classes = …}` reads as a block once `const` is a word.
      const block = `{${code.replace(/^(\s*)@const\b/, '$1 const')}\n}`
      this.read(
        block,
        base + container.start - 1,
        fileName,
        this.ts.ScriptKind.TS,
        container.classBinding,
      )
    }
  }

  /** Notes what a declaration gives the map's name to: a variable, a parameter, a class field, an import, a method. */
  private declare(node: Node, file: SourceFile): void {
    const ts = this.ts
    if (ts.isImportSpecifier(node)) {
      const imported =
        node.propertyName &&
        (ts.isIdentifier(node.propertyName) || ts.isStringLiteral(node.propertyName))
          ? node.propertyName.text
          : node.name.text
      if (imported === 'getClassMap') this.factories.add(node.name.text)
      else if (imported === 'classMap') this.names.add(node.name.text)
      return
    }
    if (
      ts.isEnumMember(node) &&
      node.initializer &&
      ts.isEnumDeclaration(node.parent) &&
      ts.isIdentifier(node.name)
    ) {
      this.constants.set(`${node.parent.name.text}.${node.name.text}`, node.initializer)
      return
    }
    if (ts.isImportClause(node) && node.namedBindings && ts.isNamespaceImport(node.namedBindings)) {
      const source = node.parent.moduleSpecifier
      if (
        source &&
        ts.isStringLiteral(source) &&
        /^@molecule\/app-ui(?:-tailwind)?$/.test(source.text)
      ) {
        this.namespaces.add(node.namedBindings.name.text)
      }
      return
    }
    if (
      !ts.isVariableDeclaration(node) &&
      !ts.isParameter(node) &&
      !ts.isPropertyDeclaration(node)
    ) {
      if ((ts.isMethodDeclaration(node) || ts.isGetAccessor(node)) && node.type) {
        if (/\bUIClassMap\b/.test(node.type.getText(file)) && ts.isIdentifier(node.name))
          this.getters.add(node.name.text)
      }
      return
    }
    const named = ts.isIdentifier(node.name) ? node.name.text : undefined
    // A name the file also gives a parameter is not followed into a constant: the two are not told apart here.
    if (named && ts.isParameter(node)) this.shared.add(named)
    const type = node.type?.getText(file) ?? ''
    if (named && /\bUIClassMap\b/.test(type)) {
      ;(type.trimStart().startsWith('(') ? this.getters : this.names).add(named)
    }
    const init = ts.isParameter(node) ? undefined : node.initializer
    if (!init) return
    if (this.givesMap(init)) {
      // `const { button, card } = getClassMap()`: each name stands for one member.
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          if (!ts.isIdentifier(element.name)) continue
          const member =
            element.propertyName && ts.isIdentifier(element.propertyName)
              ? element.propertyName.text
              : element.name.text
          this.members.set(element.name.text, member)
        }
      } else if (named) this.names.add(named)
      return
    }
    if (!named) return
    if (ts.isIdentifier(init) && this.names.has(init.text)) {
      this.names.add(named)
    } else if (
      ts.isCallExpression(init) &&
      ts.isPropertyAccessExpression(init.expression) &&
      init.expression.name.text === 'when' &&
      ts.isIdentifier(init.expression.expression) &&
      this.names.has(init.expression.expression.text) &&
      init.arguments[0] !== undefined
    ) {
      this.views.set(named, init.arguments[0])
    } else this.constants.set(named, init)
  }

  /** Whether an initializer hands out the map: its call, or the call wrapped in `$derived(…)`, `await …`. */
  private givesMap(node: Node): boolean {
    const ts = this.ts
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node)
    ) {
      return this.givesMap(node.expression)
    }
    if (ts.isAwaitExpression(node)) return this.givesMap(node.expression)
    if (!ts.isCallExpression(node)) return false
    if (isGetClassMap(ts, unwrap(ts, node.expression))) return true
    return node.arguments.length === 1 && this.givesMap(node.arguments[0])
  }

  /** The conditions `expression` puts the map under, or `null` when it is not the map. */
  private head(expression: Node, file: SourceFile): readonly Expression[] | null {
    const ts = this.ts
    const node = unwrap(ts, expression)
    if (ts.isIdentifier(node)) {
      const view = this.views.get(node.text)
      return view !== undefined ? [view] : this.names.has(node.text) ? [] : null
    }
    if (!ts.isCallExpression(node)) return null
    const callee = unwrap(ts, node.expression)
    if (ts.isIdentifier(callee))
      return this.getters.has(callee.text) || this.factories.has(callee.text) ? [] : null
    if (!ts.isPropertyAccessExpression(callee)) return null
    if (callee.name.text === 'getClassMap')
      return this.namespaces.has(callee.expression.getText(file)) ? [] : null
    if (callee.name.text !== 'when') return null
    const inner = this.head(callee.expression, file)
    return inner === null ? null : [...inner, ...node.arguments]
  }

  /** Notes a use of the map through a property access: the member, its arguments and its condition. */
  private use(node: Node, file: SourceFile, offset: number, classBindings: boolean): void {
    const ts = this.ts
    // A member taken out of the map and called by its own name: `button({ variant: 'primary' })`.
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const member = this.members.get(node.expression.text)
      if (member !== undefined) this.add(member, node.arguments, [], node, file, offset)
    }
    if (!ts.isPropertyAccessExpression(node)) return
    const member = node.name.text
    const conditions = this.head(node.expression, file)
    if (conditions === null) {
      // In a class binding the member's name says it: `class={styles.button}`, wherever `styles` was declared.
      if (!classBindings || member === 'cn' || member === 'when' || !this.membersOfMap.has(member))
        return
    }
    if (member === 'cn' || member === 'when') return
    const call =
      ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : node
    this.add(
      member,
      ts.isCallExpression(call) ? call.arguments : [],
      conditions ?? [],
      call,
      file,
      offset,
    )
  }

  /** Keeps one call of a member, with what its arguments say as far as the file does. */
  private add(
    member: string,
    args: readonly Node[],
    conditions: readonly Expression[],
    node: Node,
    file: SourceFile,
    offset: number,
  ): void {
    const start = offset + node.getStart(file)
    // A use two pieces of the file both contain is read once.
    if (this.calls.has(start)) return
    this.calls.set(start, {
      member,
      args: args.map((arg) => this.argument(arg, file)),
      conditions: conditions.map((condition) => this.argument(condition, file)),
      offset: start,
      written: node.getText(file).replace(/\s+/g, ' '),
    })
  }

  /** What an expression passes, as far as the file says. */
  private argument(node: Node, file: SourceFile, depth = 0): Argument {
    const ts = this.ts
    if (depth > 16) return UNKNOWN
    const again = (child: Node): Argument => this.argument(child, file, depth + 1)
    const value = (item: unknown): Argument => ({
      kind: 'value',
      value: item as string | number | boolean | null | undefined,
    })
    switch (node.kind) {
      case ts.SyntaxKind.StringLiteral:
      case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
        return value((node as TypeScript.StringLiteralLike).text)
      case ts.SyntaxKind.NumericLiteral:
        return value(Number((node as TypeScript.NumericLiteral).text))
      case ts.SyntaxKind.TrueKeyword:
        return value(true)
      case ts.SyntaxKind.FalseKeyword:
        return value(false)
      case ts.SyntaxKind.NullKeyword:
        return value(null)
      // An optional argument skipped for one after it: `cm.borderWidth(undefined, 'bottom')`.
      case ts.SyntaxKind.UndefinedKeyword:
        return value(undefined)
      case ts.SyntaxKind.PrefixUnaryExpression: {
        const unary = node as TypeScript.PrefixUnaryExpression
        return unary.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(unary.operand)
          ? value(-Number(unary.operand.text))
          : UNKNOWN
      }
      case ts.SyntaxKind.ParenthesizedExpression:
      case ts.SyntaxKind.AsExpression:
      case ts.SyntaxKind.SatisfiesExpression:
      case ts.SyntaxKind.NonNullExpression:
      case ts.SyntaxKind.TypeAssertionExpression:
        return again((node as TypeScript.ParenthesizedExpression).expression)
      case ts.SyntaxKind.Identifier: {
        const name = (node as TypeScript.Identifier).text
        // A parser that writes `undefined` as an identifier, as the newest do.
        if (name === 'undefined' && !this.shared.has(name)) return value(undefined)
        const init = this.shared.has(name) ? undefined : this.constants.get(name)
        return init ? again(init) : UNKNOWN
      }
      case ts.SyntaxKind.PropertyAccessExpression: {
        const access = node as TypeScript.PropertyAccessExpression
        const member = this.constants.get(access.getText(file))
        return member ? again(member) : this.entry(again(access.expression), access.name.text)
      }
      case ts.SyntaxKind.ElementAccessExpression: {
        const access = node as TypeScript.ElementAccessExpression
        if (access.argumentExpression === undefined) return UNKNOWN
        const index = again(access.argumentExpression)
        return index.kind === 'value'
          ? this.entry(again(access.expression), String(index.value))
          : UNKNOWN
      }
      case ts.SyntaxKind.ObjectLiteralExpression: {
        const entries: [string, Argument][] = []
        for (const property of (node as TypeScript.ObjectLiteralExpression).properties) {
          if (ts.isPropertyAssignment(property)) {
            const key = property.name
            const name =
              ts.isIdentifier(key) || ts.isStringLiteral(key) || ts.isNumericLiteral(key)
                ? key.text
                : ''
            if (name) entries.push([name, again(property.initializer)])
          } else if (ts.isShorthandPropertyAssignment(property))
            entries.push([property.name.text, again(property.name)])
        }
        return { kind: 'object', entries }
      }
      case ts.SyntaxKind.ArrayLiteralExpression:
        return {
          kind: 'list',
          items: (node as TypeScript.ArrayLiteralExpression).elements.map((element) =>
            element ? again(element) : UNKNOWN,
          ),
        }
      case ts.SyntaxKind.ConditionalExpression: {
        const conditional = node as TypeScript.ConditionalExpression
        return { kind: 'choice', of: [again(conditional.whenTrue), again(conditional.whenFalse)] }
      }
      case ts.SyntaxKind.BinaryExpression: {
        const binary = node as TypeScript.BinaryExpression
        const { operatorToken } = binary
        return operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          operatorToken.kind === ts.SyntaxKind.BarBarToken
          ? { kind: 'choice', of: [again(binary.left), again(binary.right)] }
          : UNKNOWN
      }
      default:
        return UNKNOWN
    }
  }

  /** The entry of a value that is written out: `SIZES.md`, `STEPS[1]`. */
  private entry(base: Argument, key: string): Argument {
    if (base.kind === 'object') return base.entries.find(([name]) => name === key)?.[1] ?? UNKNOWN
    return base.kind === 'list' ? (base.items[Number(key)] ?? UNKNOWN) : UNKNOWN
  }

  /**
   * The pattern of a use of the map through a name the file declares: `cm.flex` for a name that
   * holds the map, `cm().flex` and `getClassMap().flex` for one that returns it.
   */
  private mention(): RegExp | null {
    const holds = [...this.names].map((name) => escape(name))
    const returns = [...this.getters, ...this.factories].map(
      (name) => `${escape(name)}\\s*\\(\\s*\\)`,
    )
    if (holds.length === 0 && returns.length === 0) return null
    return new RegExp(`(?<![\\w$.])(?:${[...holds, ...returns].join('|')})\\s*\\.`)
  }
}

/**
 * The expressions of a template: what each Svelte brace holds (`{cm.cn(…)}`, Angular's `{{ … }}`)
 * and the value of each attribute. Text inside one expression is not read as another.
 */
function containers(markup: string): Container[] {
  const found: Container[] = []
  for (const match of markup.matchAll(/([\w:.[\]#@*()-]+)\s*=\s*(["'])(.*?)\2/g)) {
    const start = match.index + match[0].indexOf(match[2]) + 1
    found.push({ start, end: start + match[3].length, classBinding: /class/i.test(match[1]) })
  }
  const inside = (atOffset: number): boolean =>
    found.some(({ start, end }) => atOffset >= start && atOffset < end)
  for (let i = 0; i < markup.length; i++) {
    if (markup.charCodeAt(i) !== 0x7b /* { */ || inside(i)) continue
    let depth = 0
    let end = i
    for (; end < markup.length && !inside(end); end++) {
      if (markup.charCodeAt(end) === 0x7b) depth++
      else if (markup.charCodeAt(end) === 0x7d && --depth === 0) break
    }
    if (depth !== 0 || end >= markup.length) break
    found.push({
      start: i + 1,
      end,
      classBinding: /(?:^|\s)class\s*=\s*$/.test(markup.slice(Math.max(0, i - 40), i)),
    })
    i = end
  }
  return found
}

/** Whether an argument spec accepts a colour value. */
function takesColor(spec: ArgSpec | undefined): boolean {
  if (!spec) return false
  if (spec.kind === 'color') return true
  return spec.kind === 'one' && spec.of.some((part) => takesColor(part))
}

/** Every list of values an argument may stand for; `null` when the build cannot see it. */
function valuesOf(
  argument: Argument,
  spec: ArgSpec | undefined,
  app?: AppNames,
  varColors: readonly { var: string; fallback?: string }[] = [],
): Values {
  switch (argument.kind) {
    case 'value':
      return [[argument.value]]
    case 'choice':
      return merge(argument.of.map((one) => valuesOf(one, spec, app, varColors)))
    case 'unknown': {
      // Only a value with a list can stand for what arrives at run time.
      const listed = spec ? argDomain(spec, app) : null
      // An optional argument's list holds nothing but "left out": that is no value to give.
      const base = listed?.filter((value) => value !== undefined) ?? null
      const values =
        base && base.length > 0 && varColors.length > 0 && takesColor(spec)
          ? [...base, ...varColors]
          : base
      return values && values.length > 0 ? values.map((value) => [value]) : null
    }
    case 'list':
      return combine(
        argument.items.map((item) => valuesOf(item, undefined)),
        (values) => [[values]],
      )
    default:
      return combine(
        argument.entries.map(([, item]) => valuesOf(item, undefined)),
        (values) => [
          [{ ...Object.fromEntries(argument.entries.map(([key], index) => [key, values[index]])) }],
        ],
      )
  }
}

/**
 * One list for each way to take one value from every part; `null` when a value cannot be seen or
 * there are too many. `make` says what one choice becomes.
 */
function combine(
  parts: readonly Values[],
  make: (values: readonly unknown[]) => readonly (readonly unknown[])[],
): Values {
  let lists: readonly (readonly unknown[])[] = [[]]
  for (const part of parts) {
    if (part === null) return null
    lists = lists.flatMap((list) => part.map((one) => [...list, ...one]))
    if (lists.length > MAX_VALUES) return null
  }
  return lists.flatMap(make)
}

/** The lists of several alternatives, each once; `null` when one alternative cannot be seen. */
function merge(parts: readonly Values[]): Values {
  if (parts.some((part) => part === null)) return null
  const all = new Map<string, readonly unknown[]>()
  for (const part of parts) for (const values of part ?? []) all.set(JSON.stringify(values), values)
  return [...all.values()]
}

/** Every condition a `when(...)` was given; `null` when it is not written out. */
function conditionsOf(argument: Argument): readonly (readonly StyleCondition[])[] | null {
  // A condition that is not an object written in the call has no list to stand for it.
  const written = (
    condition: Argument,
  ): readonly (readonly (readonly [string, Argument])[])[] | null => {
    if (condition.kind === 'object') return [condition.entries]
    if (condition.kind !== 'choice') return null
    const choices = condition.of.map(written)
    return choices.some((choice) => choice === null)
      ? null
      : choices.flatMap((choice) => choice ?? [])
  }
  const objects = written(argument)
  if (objects === null) return null
  const all: StyleCondition[] = []
  for (const entries of objects) {
    let branch: readonly StyleCondition[] = [{}]
    for (const [key, item] of entries) {
      // What the key is given: as written, or every value it takes.
      const listed = item.kind === 'list' ? valuesOf(item, undefined) : null
      // A width of the app's own, as `{ px: 480 }`: that width, and never a step of the scale.
      const only = item.kind === 'object' && item.entries.length === 1 ? item.entries[0] : undefined
      const width =
        only?.[0] === 'px' &&
        only[1].kind === 'value' &&
        typeof only[1].value === 'number' &&
        Number.isFinite(only[1].value)
          ? [{ px: only[1].value }]
          : null
      const given: readonly unknown[] | null =
        item.kind === 'value'
          ? [item.value]
          : item.kind === 'object'
            ? width
            : item.kind === 'choice'
              ? item.of.every((one) => one.kind === 'value')
                ? item.of.map((one) => (one as { value: unknown }).value)
                : null
              : // Several states written as a list are one value: all of them at once.
                item.kind === 'list' && listed !== null && listed.length > 0
                ? [listed[0][0]]
                : (CONDITION_DOMAIN[key] ?? null)
      if (given === null) return null
      branch = branch.flatMap((held) => given.map((value) => ({ ...held, [key]: value })))
      if (all.length + branch.length > MAX_VALUES) return null
    }
    all.push(...branch)
  }
  return all.map((condition) => [condition])
}

/** What a member's arguments take, or `null` for a member the table does not describe. */
function specsOf(
  member: string,
  first: Argument | undefined,
  app?: AppNames,
): readonly ArgSpec[] | null {
  // A style the app defines takes the names the app declares: each is its own class.
  if (member === 'appStyle') {
    return [
      {
        kind: 'enum',
        options: Object.fromEntries([...(app?.styles ?? [])].map((name) => [name, name])),
      },
    ]
  }
  if (Object.hasOwn(WRITTEN_BY_HAND, member)) {
    const specs = WRITTEN_BY_HAND[member]
    // A padding never takes a negative step: only a margin does.
    if (
      member === 'sp' &&
      first?.kind === 'value' &&
      typeof first.value === 'string' &&
      (PADDING_PROPERTIES as readonly string[]).includes(first.value)
    ) {
      return [specs[0], { kind: 'spacing' }]
    }
    return specs
  }
  if (!Object.hasOwn(PRIMITIVE_SPECS, member)) return null
  return PRIMITIVE_SPECS[member as PrimitiveName].args
}

/** The classes one call returns under one condition. */
function emit(
  classMap: UIClassMap,
  member: string,
  condition: readonly StyleCondition[],
  args: readonly unknown[],
): readonly string[] {
  try {
    const view = condition.reduce<UIClassMapPrimitives>(
      (under, given) => under.when(given),
      classMap,
    )
    // The member's name is what the call says, so the lookup is by name.
    const found: unknown = view[member as keyof UIClassMapPrimitives]
    const result: unknown = typeof found === 'function' ? found(...args) : found
    return typeof result === 'string' ? result.split(/\s+/).filter(Boolean) : []
  } catch (_error) {
    // A value the member refuses: a development build says so where the app calls it.
    return []
  }
}

/**
 * The classes the class-map calls of one source file produce.
 *
 * @param file - The file's name, which says how it is read.
 * @param text - The file's text.
 * @param options - The parser, the class map and, for a compiled file, its declarations.
 * @returns The classes, the calls, and the calls with a value the build cannot see.
 */
export function classesUsedIn(
  file: string,
  text: string,
  options: UsedClassesOptions,
): UsedClasses {
  const ts = options.typescript
  const reader = new Reader(ts, new Set(Object.keys(options.classMap)))
  const kindOf = (name: string): TypeScript.ScriptKind =>
    /\.tsx$/.test(name)
      ? ts.ScriptKind.TSX
      : /\.jsx$/.test(name)
        ? ts.ScriptKind.JSX
        : /\.jsx?$/.test(name)
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS
  if (/\.(?:vue|svelte)$/.test(file)) {
    for (const block of text.matchAll(SCRIPT)) {
      const lang = /lang\s*=\s*["']tsx["']/.test(block[0].slice(0, block[0].indexOf('>')))
      reader.read(
        block[1],
        block.index + block[0].indexOf(block[1]),
        file,
        kindOf(lang ? 'x.tsx' : 'x.ts'),
        false,
      )
    }
    // The template: the scripts blanked out, so no script brace is read as a template's.
    reader.readTemplate(
      text.replace(SCRIPT, (block) => block.replace(/[^\n]/g, ' ')),
      0,
      file,
    )
  } else if (/\.html?$/.test(file)) {
    reader.readTemplate(text, 0, file)
  } else {
    // The declarations first: their types name what the JavaScript then calls.
    if (options.declarations)
      reader.read(options.declarations, 0, `${file}.d.ts`, ts.ScriptKind.TS, false)
    reader.read(text, 0, file, kindOf(file), false)
    // An Angular component's inline template: `template: `<div [class]="cm().surface">…</div>``.
    for (const match of text.matchAll(/\btemplate\s*:\s*(`[^`]*`|"[^"\n]*"|'[^'\n]*')/g)) {
      reader.readTemplate(match[1].slice(1, -1), match.index + match[0].indexOf(match[1]) + 1, file)
    }
  }

  const classes = new Set<string>()
  const calls: ClassMapCall[] = []
  const unseen: UnseenValue[] = []
  for (const call of reader.found) {
    const position = at(text, call.offset)
    calls.push({ ...position, member: call.member, written: call.written })
    const specs = specsOf(call.member, call.args[0], options.app)
    const conditions: readonly (readonly StyleCondition[])[] | null =
      call.conditions.length === 0
        ? [[]]
        : (combine(call.conditions.map(conditionsOf), (held) => [held.flat()]) as
            readonly (readonly StyleCondition[])[] | null)
    const written = call.args.map((argument, index) =>
      valuesOf(argument, specs ? specs[index] : undefined, options.app, reader.varColors),
    )
    const valueUnseen = written.some((part) => part === null)
    const given = valueUnseen ? null : combine(written, (values) => [values])
    // What one call stands for is kept small: the conditions it may be under, times the values it may take.
    const tooMany =
      given !== null && conditions !== null && given.length * conditions.length > MAX_VALUES
    if (conditions === null || given === null || tooMany) {
      // A member the table does not describe (a component helper) covers its own options in `theme.css`.
      // A style the app defines is described by what the app declares, which may be nothing.
      if (specs) {
        const example =
          call.member === 'appStyle'
            ? `appStyle('${[...(options.app?.styles ?? [])][0] ?? '…'}')`
            : exampleOf(
                call.member,
                specs,
                written.findIndex((part) => part === null),
              )
        unseen.push({
          ...position,
          written: call.written,
          fix:
            conditions === null && !valueUnseen
              ? `Write the condition in the call, for example cm.when({ on: 'hover' }).${call.member}(…).`
              : tooMany
                ? `This call would stand for more than ${MAX_VALUES} classes. Narrow it, for example ${example}.`
                : `Write the value in the call, for example ${example}, or choose between a few values in the call. A value known only when the app runs is an inline style.`,
        })
      }
      continue
    }
    for (const condition of conditions) {
      for (const args of given) {
        for (const className of emit(options.classMap, call.member, condition, args))
          classes.add(className)
      }
    }
  }
  return { classes: [...classes], calls, unseen }
}
