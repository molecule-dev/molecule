/**
 * The `molecule-local/no-raw-class-names` ESLint rule.
 *
 * ## What it enforces
 *
 * molecule AGENTS.md Rule 5: styling-library class names live only in ClassMap bond packages
 * (`@molecule/app-ui-tailwind`, …). Everything else styles through `getClassMap()`, so swapping the
 * styling library is one bond change and every framework's UI package renders the same styles from
 * the same calls. A class written as text anywhere else is a class the bond cannot see: it survives
 * a styling swap unstyled, a port to another framework or to a renderer without CSS (React Native,
 * Flutter) has nothing to map it to, and a framework port that copies it diverges from the bond.
 * Found 2026-11-13: four React UI components carried raw strings inside `cm.cn(...)`, so nothing
 * caught them. Found 2026-12-07: the rule saw only the class positions listed under "all", and
 * 92 package strings and 93,483 class names across the flagship apps sat in positions it never read.
 *
 * ## What it reports
 *
 * A string literal (or the static text of a template literal) that is class text. Where a string is
 * class text is decided by what it is bound to, not by what it looks like:
 *
 * - `all` (the default; every class name reports): the string is the value of
 *   - a JSX `className` / `class` attribute, or a prop named for classes (`iconClass`,
 *     `wrapperClassName`, `classes`);
 *   - `cm.cn(...)` / `cn(...)` / `clsx(...)` / `cva(...)`, through `?:`, `&&`, `||`, `??`, arrays and
 *     `as` assertions;
 *   - a `class` / `className` / class-named key of an object literal;
 *   - a variable, parameter, class field or function whose name means a class list (`baseClass`,
 *     `dotClasses`, `classNames`);
 *   - `el.className = …`, `classList.add/remove/toggle/replace(…)`,
 *     `setAttribute('class', …)`;
 *   - a `class="…"` attribute in a Vue or Svelte template, and the expression of `:class`,
 *     `class={…}` and `class:list={…}`;
 *   - a static `class="…"` attribute inside a string (an Angular inline template).
 * - `tailwind` (needs the Tailwind oracle in `settings['molecule-local'].tailwind`): the same
 *   positions, reporting the class names Tailwind turns into CSS and leaving the app's own class
 *   names alone. It also reads positions that may or may not hold class text, and reports them only
 *   when every token is a Tailwind class and one is more than a plain word (`bg-error`, `md:flex`,
 *   never `inline-flex` used as a CSS keyword):
 *   - a class-named lookup value under an option key (`{ error: 'bg-error' }`, `accentColor="…"`,
 *     `{ color: 'text-violet-300' }`), and a free string that is a class list
 *     (`{ success: 'bg-success' }` in a tone map);
 *   - a test's class assertion (`expect(el.className).toContain('flex')`, `toHaveClass`) and a class
 *     list inside a test body; never an assertion on a style (`expect(style).toContain('flex')`),
 *     and never an attribute matcher (`querySelector('[data-id="flex"]')`);
 *   - a class selector (`querySelector('.md\\:hidden')`);
 *   - a class name glued together at runtime (`` `text-${size}` ``, `` `hover:${state}` ``).
 * - `all-and-tailwind` (needs the Tailwind oracle): both judgements together, for a package source.
 *   Every class name in the positions `all` reads reports (`raw` when it is not the styling
 *   library's), and the styling library's class names report wherever `tailwind` reads them. Found
 *   2026-12-07: under `all` a tone map is no position at all, so ten packages carried 75 class
 *   names in `const DOT_COLOR = { error: 'bg-error' }` and nothing reported.
 *
 * Calls on the ClassMap (`cm.button({ variant: 'primary' })`, `cm.position('relative')`) are the
 * sanctioned API: their values are options, never classes. Values compared (`layout === 'grid'`),
 * object keys, imports and type positions are never class text. The `allow` option lists exact
 * strings a package may still use (a test token).
 *
 * ## The call it names, and the fix
 *
 * A report names the calls that return the classes: `Write cm.sp('p', 4), cm.bgColor('error')
 * instead`. Which call returns a class is the installed class map's answer, never a pattern's, so
 * it comes from `classCallSource` in `settings['molecule-local']`, which `moleculeEslintConfig`
 * loads from the workspace's own `@molecule/app-ui-tailwind` (`./class-calls.mjs`). A workspace
 * whose bond cannot say gets the report without the calls.
 *
 * A colour the app adds to its theme (`bg-accent`, from `--color-accent` in its stylesheet) is
 * read once the app declares it for the type checker in `src/app-colors.d.ts` (`interface
 * AppColors { accent: true }`). Until then the class is reported with the declaration to add, and
 * nothing is written: the call would not compile (`appColour`).
 *
 * The fix writes those calls, in a run that applies fixes (`eslint --fix`), wherever that cannot
 * change what renders:
 *
 * - the string is known to be class text: by where it sits (the positions `all` reads), or by the
 *   name of what holds it (`chipClass`, `function tileClass()`) unless it is one bare word, which
 *   a value of another kind can share (`'transition'`). A string that only looks like a class list
 *   is named and never written: its shape cannot say what it is for. Never markup, never a
 *   selector, never a test file;
 * - it is a literal, or a template with no hole; `as const` and a tagged template keep it;
 * - the class map is reachable where the string is evaluated: `cm` where that name is bound to
 *   the map, else a `cm` the fix declares at the top of the outermost function around the string
 *   (`const cm = getClassMap()`, imported when the file lacks it), which stands for every string
 *   in that function. Where something defers the call but gives no place for the declaration (an
 *   instance field, an arrow that returns an expression), the calls are made on `getClassMap()`.
 *   At the top of a module, and in a static field's initializer, nothing is written: the module
 *   runs before the app has bonded a map, and `getClassMap()` throws there.
 *
 * An argument of a composer (`cm.cn(cm.card, 'gap-4 p-4')`) becomes the calls as separate
 * arguments; any other string becomes one call, or the arguments of the class map's own composer
 * (`cm.cn(cm.flex(), cm.gap(4))`), as a component writes them. The app's own class names stay as
 * text beside the calls. A class the map has no call for is named on its own; its string is
 * rewritten only inside a composer, where each part becomes an argument of its own, so what is
 * left to report is that class alone.
 *
 * A string joined to a value beside it keeps the whitespace that joins them, as text of its own
 * (`'p-4 ' + tone` becomes `cm.sp('p', 4) + ' ' + tone`; `el.className += ' p-4'` becomes
 * `el.className += ' ' + cm.sp('p', 4)`): a call has no edge to keep, and without the space the
 * last class of one value and the first of the next become one word. There the string is a list of
 * a composer's own, so a class with no call stays as an argument beside the calls. Found
 * 2026-12-08: the rewrite of the flagship apps joined `tabular-nums` to `text-surface` in 141
 * places, and only the browser comparison of the built apps saw it.
 *
 * The composer is written only where it leaves the list as it stands. A Tailwind app's startup
 * registers a class merger that drops an earlier class a later one conflicts with, and a list an
 * element shows as it stands was never merged: `pt-6` before `p-4` loses its padding, an app's own
 * `text-glow-secondary` the colour before it. Such a list is joined as it stood
 * (`[cm.sp('mt', 8), cm.sp('p', 4)].join(' ')`). Found 2026-12-08 in 7 lists of the flagship apps,
 * by the same comparison.
 *
 * ## Why the rule needs Tailwind to answer
 *
 * An app may name its own classes (`chart-tooltip`) and hand a library its own (`ql-editor`). No
 * pattern tells those from utilities without guessing in both directions, so with
 * `classes: 'tailwind'` the workspace's own Tailwind build answers (`./tailwind.mjs`).
 *
 * @module
 */

import { TEST } from './shared.mjs'

/** Methods of `classList` whose string arguments are class names. */
const CLASS_LIST_METHODS = new Set(['add', 'remove', 'toggle', 'replace'])
/** Functions that take class strings and return a class list. */
const COMPOSERS = new Set([
  'cn',
  'clsx',
  'classnames',
  'classNames',
  'cx',
  'cva',
  'twMerge',
  'twJoin',
  'mergeClasses',
  'joinClasses',
  'classcat',
  'cxf',
])
/** Calls whose first string argument is a DOM or test selector. */
const SELECTORS = new Set([
  'querySelector',
  'querySelectorAll',
  'closest',
  'matches',
  'getElementsByClassName',
  'locator',
  'waitForSelector',
  'findAll',
  'findOne',
  'select',
  'selectAll',
  '$',
  '$$',
  'locatorFrom',
])
/** Calls that look a value up in a list: their string argument is an option value. */
const MEMBERSHIP = new Set(['includes', 'indexOf', 'startsWith', 'endsWith', 'lastIndexOf', 'has'])
const ASSERT_CLASS = new Set(['toHaveClass', 'toHaveClassContaining'])
const ASSERT_VALUE = new Set([
  'toContain',
  'toMatch',
  'toBe',
  'toEqual',
  'toMatchObject',
  'toStrictEqual',
  'toContainHTML',
])
/** Calls whose string arguments are names and prose (`it('renders')`, `t('key')`, `new Error('…')`). */
const PROSE_CALLS = new Set([
  'it',
  'test',
  'describe',
  'xdescribe',
  'xtest',
  'xit',
  'log',
  'error',
  'warn',
  'info',
  'debug',
  't',
  'translate',
  'sprintf',
  'format',
  'throw',
  'Error',
  'TypeError',
  'rejects',
  'throws',
  'fail',
  'expect',
])
/** Object keys whose string values are prose. */
const PROSE_KEYS = new Set([
  'title',
  'description',
  'label',
  'text',
  'alt',
  'placeholder',
  'name',
  'message',
  'content',
  'summary',
  'caption',
  'tooltip',
  'hint',
  'heading',
  'subtitle',
  'ariaLabel',
  'children',
  'body',
  'copy',
  'note',
  'help',
  'helperText',
  'errorMessage',
  'error',
  'prefix',
  'suffix',
  'legend',
  'action',
  'reason',
  'detail',
  'details',
  'longDescription',
  'shortDescription',
  'tagline',
  'keywords',
  'question',
  'answer',
  'prompt',
  'aria-labelledby',
  'aria-label',
  'aria-describedby',
  'aria-controls',
  'aria-valuetext',
  'testId',
  'domId',
  'elementId',
  'data-mol-id',
])
/** Object keys whose values are options, CSS keywords or colour words that collide with class names. */
const OPTION_KEYS = new Set([
  'color',
  'background',
  'bg',
  'fill',
  'stroke',
  'borderColor',
  'backgroundColor',
  'display',
  'position',
  'align',
  'justify',
  'textAlign',
  'fontWeight',
  'fontStyle',
  'textTransform',
  'textDecoration',
  'overflow',
  'visibility',
  'whiteSpace',
  'cursor',
  'float',
  'clear',
  'resize',
  'listStyleType',
  'listStylePosition',
  'verticalAlign',
  'writingMode',
  'wordBreak',
  'overflowWrap',
  'touchAction',
  'userSelect',
  'pointerEvents',
  'fontFamily',
  'direction',
  'units',
  'format',
  'locale',
  'lang',
  'language',
  'theme',
  'mode',
  'size',
  'variant',
  'shape',
  'weight',
  'kind',
  'type',
  'status',
  'state',
  'level',
  'rank',
  'priority',
  'severity',
  'category',
  'tag',
  'value',
  'default',
  'data',
  'id',
  'key',
  'role',
  'slug',
  'path',
  'href',
  'url',
  'src',
  'unit',
  'icon',
  'side',
  'axis',
  'orientation',
  'alignItems',
  'justifyContent',
  'flexDirection',
  'font',
  'family',
  'tone',
  'intent',
  'appearance',
  'emphasis',
  'currency',
  'symbol',
  'char',
  'glyph',
])
/** Keys whose values are identifiers, never classes: a record id such as `p-1` is shaped like a utility. */
const NEVER_CLASS_KEYS = new Set([
  'id',
  'key',
  'domId',
  'elementId',
  'testId',
  'data-mol-id',
  'slug',
  'path',
  'href',
  'url',
  'src',
  'value',
  'data',
  'char',
  'symbol',
  'currency',
  'format',
  'units',
])
/** Keys that are CSS property names: their values are CSS keywords (`display: 'inline-table'`). */
const CSS_PROP_KEYS = new Set([
  'background',
  'fill',
  'stroke',
  'borderColor',
  'backgroundColor',
  'display',
  'position',
  'align',
  'justify',
  'textAlign',
  'fontWeight',
  'fontStyle',
  'textTransform',
  'textDecoration',
  'overflow',
  'visibility',
  'whiteSpace',
  'cursor',
  'float',
  'clear',
  'resize',
  'listStyleType',
  'listStylePosition',
  'verticalAlign',
  'writingMode',
  'wordBreak',
  'overflowWrap',
  'touchAction',
  'userSelect',
  'pointerEvents',
  'fontFamily',
  'direction',
  'alignItems',
  'justifyContent',
  'flexDirection',
])
/**
 * A binding or key that means "CSS class": `class`, `classes`, `className`, `iconClass`,
 * `wrapperClasses`, `classList`. Narrow on purpose: `classSchedule` (a school timetable) and
 * `ClassCard` are not about CSS classes.
 */
const STRONG_NAME =
  /^(class|classes|className|classNames|classList|classMap|classPrefix)$|[a-z0-9](Class|Classes|ClassName|ClassNames)$|^class(List|Map|Names?|Prefix|For|Of)[A-Z]/
/** A binding that often, not always, holds class text. */
const WEAK_NAME = /(style|size|variant|palette|appearance|theme)/i
/** A prop that carries a colour or tone: its value is often a raw class list (`accentColor="border-primary"`). */
const TONE_ATTR = /(tone|tint|color|colour|accent|tile|glyph)/i
/** A test assertion whose subject is plainly an id, a name or an option says nothing about classes. */
const ID_SUBJECT =
  /(?:^|[.?])(?:id|ids|uuid|guid|key|keys|slug|name|href|url|path|src|code|locale|lang|model|token|hash|mime|type|kind|status|state|variant|theme|mode|size|level|role|tag|label|title|message|text|alt)\??$/i
/** Receivers that hold the ClassMap: `cm`, `this.cm`, `getClassMap()`. */
const CM_NAMES = new Set(['cm', 'classMap', 'deviceClassMap', 'cmForActions', 'getClassMap'])
const STATIC_CLASS_ATTRIBUTE = /(?:^|[\s<])class="([^"]*)"/g
/**
 * Class names a style object also uses as a CSS keyword value (`display: 'inline-flex'`,
 * `textDecoration: 'line-through'`, `fontVariantNumeric: 'tabular-nums'`,
 * `transitionTimingFunction: 'ease-in-out'`), so under an option key, in a loose position or in a
 * test's assertion on a style they are not evidence of Tailwind. A plain word never is (it has no
 * step or variant), so the list holds the hyphenated ones only. `color` is not among the keys they
 * answer to: `{ color: 'text-violet-300' }` is a common class map.
 */
const AMBIGUOUS_CSS = new Set([
  'inline-block',
  'inline-flex',
  'inline-grid',
  'break-all',
  'break-words',
  'table-row',
  'table-cell',
  'table-caption',
  'list-item',
  'flow-root',
  'line-through',
  'overline',
  'lining-nums',
  'oldstyle-nums',
  'proportional-nums',
  'tabular-nums',
  'diagonal-fractions',
  'stacked-fractions',
  'ease-in',
  'ease-out',
  'ease-in-out',
  'step-start',
  'step-end',
])
/** A class name that is more than a plain word: a utility has a step, a variant or a value. */
const STRUCTURED = /[-:[/.%]/

/** What a string may sit inside and still be a function's value as it stands. */
const VALUE_WRAPPERS = new Set([
  'ConditionalExpression',
  'LogicalExpression',
  'ArrayExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'ChainExpression',
  'ParenthesizedExpression',
  'TemplateLiteral',
  'AssignmentPattern',
])
/** The three nodes a function is. */
const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
])
/** A class field, in each grammar a parser writes one in. */
const FIELD_TYPES = new Set([
  'PropertyDefinition',
  'TSAbstractPropertyDefinition',
  'AccessorProperty',
])
/** What a function is wrapped in where it is passed: `(() => { … })`, `(fn as () => void)`. */
const WRAPPERS = new Set([
  'ParenthesizedExpression',
  'ChainExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
])
/** A hook, as React's rules name one: `useEffect`, `useTheme`, `React.useLayoutEffect`. */
const HOOK_NAME = /^use[A-Z0-9]/

/** Operators that compare a value: a string compared is an option value, never class text. */
const COMPARISONS = new Set(['===', '==', '!=', '!==', '<', '>', '<=', '>=', 'instanceof', 'in'])

/** A token shaped like a utility: lowercase, and carrying a hyphen, variant or bracket. */
const isUtilityShaped = (token) =>
  /^[a-z0-9!][[\w!:/.%()-]*$/.test(token) && token.length <= 48 && /[-:[]/.test(token)
/** A string that is a class list: one to eight tokens, every one shaped like a utility. */
const isClassList = (text) => {
  const tokens = text.trim().split(/\s+/)
  return tokens.length >= 1 && tokens.length <= 8 && tokens.every(isUtilityShaped)
}
/**
 * A record id (`order-1`, `row-1`): shaped exactly like a spacing, order or grid utility, so a loosely
 * placed single token of this shape is not evidence of Tailwind.
 */
const isRecordId = (token) =>
  /^(orders?|rows?|cols?|items?|users?|posts?|pages?|nodes?|files?|tasks?|cards?|lines?|steps?|tags?|refs?|skus?|products?|prod|cats?|categories|units?|events?|rules?|fields?|forms?|blocks?|slots?|tabs?|cells?|tracks?|clips?|scenes?|shapes?|layers?|frames?|groups?|teams?|orgs?|apps?|repos?|branches|commits?|builds?|deploys?|releases?|versions?|drafts?|invoices?|quotes?|bookings?|tickets?|alerts?|incidents?|comments?|messages?|threads?|channels?|chats?|rooms?|seats?|tables?|guests?|hotels?|flights?|vehicles?|drivers?|trips?|routes?|stops?|stores?|shops?|deals?|coupons?|parents?|children|subs?)-\d+$/.test(
    token,
  )
const isRecordIdString = (text) => !/\s/.test(text.trim()) && isRecordId(text.trim())

/**
 * The class names a selector names (`.a.b > .c` gives `a`, `b`, `c`); an id, a tag and an
 * attribute matcher name none.
 *
 * @param {string} selector - The selector text.
 * @returns {string[]} The class names it selects by.
 */
const selectorTokens = (selector) => {
  const out = []
  // An escaped colon (`md\\:hidden`) stands for a private-use character while the selector is cut
  // apart, so the variant's colon is not taken for a pseudo-class.
  const escapedColon = '\uE000'
  const cleaned = selector
    .replace(/\\:/g, escapedColon)
    .replace(/\[class[*^~$|]?=["']?([^"'\]]+)/g, ' $1 ')
  for (let part of cleaned.split(/[\s>+~,]+/)) {
    part = part.replace(/^\./, '').split(':')[0].split(escapedColon).join(':').trim()
    if (part) out.push(part)
  }
  return out
}

/**
 * The interpolated value must plausibly be a class parameter (a size, a scale step), not an id and
 * not a position or a length in a list: `` `line-${index}` `` and `` `block-${items.length}` `` are
 * keys, and `` `slide-${i}` `` is a label (Tailwind enumerates `slide-in-from-*`, so `slide-` starts
 * a real class).
 */
const PARAM_OK =
  /^(n|x|y|w|h|p|m|v|val|value|step|level|size|sizes|scale|cols?|columns?|rows?|span|weight|tone|color|colour|variant|dir|direction|side|axis|align|justify|gap|pad|padding|margin|width|height|opacity|z|order|offset|count|pct|percent|amount|num|number|tier|rank|degree|deg|factor|ratio|total|depth|indent|col|row|shade|tint|strength|radius|duration|delay|easing|elevation)$/
const PARAM_SUFFIX =
  /(size|scale|step|level|weight|width|height|opacity|column|colspan|indent|depth|shade|radius|columns)$/i
const PARAM_BAD =
  /(id|key|uuid|slug|name|label|title|href|url|path|type|kind|code|mime|hash|token)$/i

/**
 * A test assertion whose subject is plainly a style value says nothing about classes, whatever its
 * expected word is: `expect(style).not.toContain('backdrop-filter')`,
 * `expect(icon.getAttribute('fill')).toBe('currentColor')`,
 * `expect(defaultTransitions.fast).toContain('ease-in-out')`. Each expected word is also a utility's
 * name, and the rule has only the words to go by.
 */
const STYLE_SUBJECT =
  /transition|animation|easing|timing|(?:^|[.(\s'"])(?:style|styles|fill|stroke)(?:$|[.)\s'"])/i
/**
 * An attribute matcher (`[data-id="x"]`, `[aria-expanded]`) names an attribute, never a class.
 * Tailwind writes a rule for any bracketed word (`[data-id="x"]` becomes an invalid property), so
 * the oracle alone cannot tell the two apart.
 */
const ATTRIBUTE_MATCHER = /^\[[^\]\s=]+[\^$*~|]?=?[^\]\s]*\]$/

/**
 * Whether an interpolated expression is plausibly a class parameter: `p-${a.id}` is an element id,
 * `text-${size}` a class.
 *
 * @param {string} expression - The expression's source text.
 * @returns {boolean} True when it can be a class parameter.
 */
const classParamLike = (expression) => {
  const segments = String(expression || '')
    .split(/[.??[\]()\s]+/)
    .filter(Boolean)
  const last = segments[segments.length - 1] || ''
  if (!/^[A-Za-z_$][\w$]*$/.test(last)) return true // an expression (a call, arithmetic), not a plain identifier
  if (PARAM_BAD.test(last)) return false
  return PARAM_OK.test(last) || PARAM_SUFFIX.test(last)
}

const keyName = (key) => {
  if (!key) return ''
  if (key.type === 'Identifier') return key.name
  if (key.type === 'Literal') return String(key.value)
  return ''
}

/** `{ object, name }` of a call's callee: `a.b.c(…)` gives `{ object: 'a.b', name: 'c' }`. */
const calleeInfo = (call) => {
  const callee = call.callee
  if (callee.type === 'Identifier') return { object: '', name: callee.name }
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property.type === 'Identifier'
  ) {
    const object = callee.object
    const text = sourceTextOf(object)
    return { object: text, name: callee.property.name }
  }
  return { object: '', name: '' }
}

/** Source text of an expression node without a SourceCode, for a receiver's final identifier. */
function sourceTextOf(node) {
  switch (node.type) {
    case 'Identifier':
      return node.name
    case 'ThisExpression':
      return 'this'
    case 'MemberExpression':
      return node.computed ? '' : `${sourceTextOf(node.object)}.${node.property.name}`
    case 'ChainExpression':
      return sourceTextOf(node.expression)
    case 'CallExpression': {
      const callee = calleeInfo(node)
      return callee.object ? `${callee.object}.${callee.name}()` : `${callee.name}()`
    }
    default:
      return ''
  }
}

/** Whether a receiver's final identifier is the ClassMap: `cm`, `this.cm`, `getClassMap()`. */
const isCmReceiver = (object) => {
  const match = String(object || '').match(/(?:^|\.)([A-Za-z_$][\w$]*)(?:\(\))?$/)
  return !!match && CM_NAMES.has(match[1])
}

/** Whether a call takes class lists and returns one: the ClassMap's `cn`, or `clsx`, `cva`, ... */
const takesClasses = (call) => {
  const { object, name } = calleeInfo(call)
  return isCmReceiver(object) ? name === 'cn' : COMPOSERS.has(name)
}

/**
 * The `molecule-local/no-raw-class-names` rule.
 *
 * @type {import('eslint').Rule.RuleModule}
 */
export const noRawClassNames = {
  meta: {
    type: 'problem',
    // A fix writes a class list as the calls that return its classes, when that can be done
    // without changing what renders (`rewriteFix`).
    fixable: 'code',
    docs: {
      description: 'Forbid class names outside ClassMap bond packages; style through getClassMap()',
    },
    schema: [
      {
        type: 'object',
        properties: {
          allow: { type: 'array', items: { type: 'string' } },
          classes: { enum: ['all', 'tailwind', 'all-and-tailwind'] },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      raw: 'CSS class "{{text}}" outside the ClassMap. Use a `cm.*` token from getClassMap() (when none fits, add one to UIClassMap in @molecule/app-ui and to the ClassMap bonds). Only ClassMap bond packages may contain class names (molecule AGENTS.md Rule 5).',
      rawCalls:
        'CSS class "{{text}}" is written as text. Write {{calls}} instead: calls on the class map (`const cm = getClassMap()`), which every styling bond answers. Only ClassMap bond packages may contain class names (molecule AGENTS.md Rule 5).',
      tailwind:
        'Tailwind class "{{text}}" is written as text. Take it from getClassMap(): use the `cm.*` method that returns it, or add that method to UIClassMap in @molecule/app-ui and the ClassMap bonds. Class names belong only in the Tailwind bond packages (molecule AGENTS.md Rule 5).',
      tailwindCalls:
        'Tailwind class "{{text}}" is written as text. Write {{calls}} instead: calls on the class map (`const cm = getClassMap()`), which every styling bond answers. Class names belong only in the Tailwind bond packages (molecule AGENTS.md Rule 5).',
      rawConstant:
        'CSS class "{{text}}" is written as text in a value the module builds as it loads, before the app has a class map, so no call can stand there. Write {{calls}} instead, inside the function that uses the value. Only ClassMap bond packages may contain class names (molecule AGENTS.md Rule 5).',
      tailwindConstant:
        'Tailwind class "{{text}}" is written as text in a value the module builds as it loads, before the app has a class map, so no call can stand there. Write {{calls}} instead, inside the function that uses the value. Class names belong only in the Tailwind bond packages (molecule AGENTS.md Rule 5).',
      tailwindPartly:
        'Tailwind class "{{text}}" is written as text, and the class map has no call that returns it: add one to UIClassMap in @molecule/app-ui and the ClassMap bonds. The other classes of its string are {{calls}}.',
      built:
        'A class name is built from text here ({{fragment}}). Pass typed values to a ClassMap method instead, such as cm.gap(n), never `gap-${n}` (molecule AGENTS.md Rule 5).',
      appColour:
        'Tailwind class "{{text}}" is written as text, and names a colour this app defines ({{colours}}) that is not declared for the type checker. Declare it in `src/app-colors.d.ts`: `export {}` and `declare module \'@molecule/app-ui\' { interface AppColors { {{declare}} } }`. The fix then writes the call.',
    },
  },
  create(context) {
    const options = context.options[0] ?? {}
    const allow = new Set(options.allow ?? [])
    // Both modes that load the oracle let it read where a class may hide; only `all` holds a class
    // position to the ClassMap alone, with no oracle to ask. `all-and-tailwind` does both.
    const tailwindMode = options.classes === 'tailwind' || options.classes === 'all-and-tailwind'
    const everyClass = options.classes !== 'tailwind'
    const oracle = context.settings['molecule-local']?.tailwind
    // The installed class map's own reading of a class into the call that returns it, when the
    // workspace has that bond: it names the call in the message and writes the fix.
    const classCallSource = context.settings['molecule-local']?.classCallSource
    // The colours the tokens name that the app defines and has not declared for the type checker,
    // when the workspace has that reading.
    const undeclaredColours = context.settings['molecule-local']?.undeclaredColours
    // Whether the class map's composer leaves a list of classes as it stands, when the workspace
    // has that reading; where it does not say, nothing merges and the composer only joins.
    const composerKeeps = context.settings['molecule-local']?.composerKeeps
    if (tailwindMode && !oracle?.isClass) {
      throw new Error(
        "molecule-local/no-raw-class-names is set to classes: 'tailwind' without a Tailwind oracle. Load one with loadTailwindOracle and pass it as settings['molecule-local'].tailwind, or build the config with moleculeEslintConfig.",
      )
    }
    const sourceCode = context.sourceCode
    const isTest = TEST.test(context.filename) || TEST.test(context.physicalFilename)
    /** Nodes whose whole value is class text (a template's `class={…}` expression). */
    const forced = new WeakMap()
    const STRONG = { kind: 'strong' }
    const WEAK = { kind: 'weak' }
    // Class text by the name of what holds it (`chipClass`, `function tileClass()`). A name says
    // what a value is for, and a value of another kind can share a class's spelling: `'transition'`
    // returned by a function named for a class is a state's name in one app.
    const NAMED = { kind: 'strong', named: true }

    const isClass = (token) => oracle?.isClass(token) ?? false

    /** Judge one string that sits at `node`, found to be class text by `verdict`. */
    const check = (node, text, verdict) => {
      const trimmed = text.trim()
      if (!trimmed || !verdict) return
      if (verdict.token) {
        if (tailwindMode && isClass(verdict.token)) report(node, 'tailwind', verdict.token)
        return
      }
      // A long or multi-line string where class text only may sit is prose or markup.
      if (verdict.kind === 'weak' && (trimmed.length > 400 || /\n/.test(trimmed))) return
      const tokens = verdict.selector
        ? selectorTokens(trimmed)
        : trimmed.split(/\s+/).filter(Boolean)
      const offenders = offendersOf(tokens, verdict)
      if (!offenders.length) return
      const shown = tailwindMode ? offenders.join(' ') : trimmed
      if (allow.has(trimmed) || allow.has(shown)) return
      const kind = tailwindMode && offenders.every(isClass) ? 'tailwind' : 'raw'
      // Inside markup and a selector even the calls are not named: no call stands in their place.
      if (verdict.markup || verdict.selector) return report(node, kind, shown)
      // A colour the app defines but has not declared would not compile as a call: it is named
      // before anything is written, with the declaration that makes the calls compile.
      const undeclared =
        typeof undeclaredColours === 'function' ? undeclaredColours(offenders) : null
      if (undeclared)
        return context.report({
          node,
          messageId: 'appColour',
          data: {
            text: shown,
            colours: undeclared.map((colour) => `'${colour}'`).join(', '),
            declare: undeclared.map((colour) => `'${colour}': true`).join('; '),
          },
        })
      const read = rewriteOf(node, tokens, verdict.kind === 'strong', verdict.named === true, text)
      if (!read?.shown) return report(node, kind, shown)
      // A class the map has no call for is named on its own; the calls beside it are the rest. Where
      // the string is joined to a value beside it and cannot be rewritten, no calls are named: read
      // as what to write in the string's place, they would drop what joins the two.
      if (read.unread.length) {
        if (read.joined && !read.fix) return report(node, kind, read.unread.join(' '))
        return context.report({
          node,
          messageId: 'tailwindPartly',
          data: { text: read.unread.join(' '), calls: read.shown },
          fix: read.fix ?? null,
        })
      }
      // A value the module builds as it loads has no class map to call: the calls are named for
      // the function the value belongs in.
      context.report({
        node,
        messageId: read.loadTime ? `${kind}Constant` : `${kind}Calls`,
        data: { text: shown, calls: read.shown },
        fix: read.fix ?? null,
      })
    }

    /** Report a class list, or a class name built from text, at the node it sits on. */
    function report(node, messageId, text) {
      context.report({ node, messageId, data: { text, fragment: text } })
    }

    /**
     * A class list read into the calls that return its classes, and the fix that writes them
     * without changing what renders.
     *
     * The classes the map has a call for are named and, where the string is known to be class text
     * and the map is reachable when it is evaluated, written. The app's own class names stay as
     * text beside them. A class the map has no call for stays as text too and is named on its own
     * (`unread`): its string is rewritten only where each part becomes an argument of its own, so
     * what is left to report is that class alone. Without the fix the calls are still named.
     *
     * @param {import('estree').Node} node - The string literal or template quasi.
     * @param {string[]} tokens - The class names of the list, in order.
     * @param {boolean} known - Whether the string is known to be class text by where it sits or by
     *   the name of what holds it. A string that only looks like one is named and left: its shape
     *   cannot say what it is for.
     * @param {boolean} named - Whether only the name of what holds the string says it is class text.
     * @param {string} text - The string as written, with the whitespace at its edges.
     * @returns {{ shown: string, unread: string[], joined: boolean, loadTime: boolean, fix: ((fixer: import('eslint').Rule.RuleFixer) => import('eslint').Rule.Fix[]) | null } | null}
     *   The calls as a component writes them, the classes with no call, whether the string is joined
     *   to a value beside it, whether the value is built as the module loads, and the fix; or `null`
     *   when no class has a call.
     */
    function rewriteOf(node, tokens, known, named, text) {
      if (isTest || typeof classCallSource !== 'function') return null
      // Each part is a call without its `cm.`, or a run of names that stay as text.
      const parts = []
      const unread = []
      for (const token of tokens) {
        const call = classCallSource(token)
        if (call) parts.push({ call: call.replace(/^cm\./, '') })
        else if (everyClass && isClass(token)) return null
        else {
          if (isClass(token)) unread.push(token)
          const last = parts[parts.length - 1]
          // Names that stay as text and sit together make one piece of the list.
          if (last?.text) last.text = `${last.text} ${token}`
          else parts.push({ text: token })
        }
      }
      const calls = parts.filter((part) => part.call)
      if (!calls.length) return null
      const target = literalTargetOf(node)
      const access = target ? accessAt(target.node) : null
      // Whitespace that joins the string to a value beside it is not the class map's to write: it
      // stays, as text of its own, so the two are joined as they were. Named too, where the string
      // is only named: read as what to write in the string's place, the calls alone would drop it.
      const joined = target ? joinedTextOf(target.node, text) : null
      // A class left as text keeps the string whole, unless each part becomes an argument of its own.
      const separate = target ? composerArguments(target.node, parts) : null
      // Several parts become the composer's arguments. A composer whose merger drops an earlier
      // class a later one conflicts with (`pt-6` before `p-4`) would change what the list shows:
      // that list is joined as it stood, and the composer is left out.
      const merges =
        parts.length > 1 &&
        !separate &&
        typeof composerKeeps === 'function' &&
        !composerKeeps(tokens)
      // The message names the calls as the fix writes them where the string stands.
      const reach = access?.text ?? 'cm.'
      const shown = unread.length
        ? calls.map((part) => `${reach}${part.call}`).join(', ')
        : replacementFor(target, reach, parts, joined, merges)
      // A bare word (`'transition'`, `'hidden'`) is spelled the same as values of other kinds. Where
      // only a name says the string is a class list, writing the call could change what the value
      // is for: it is named, and left.
      const bare = tokens.length === 1 && !STRUCTURED.test(tokens[0])
      // A string that only looks like a class list is named, and left: its shape cannot say what it
      // is for (`'fade-in'` is an animation's name), so writing the calls is left to its author.
      const written =
        !!target &&
        !!access &&
        !access.outOfScope &&
        known &&
        !(named && bare) &&
        parts.every((part) => part.call || quoted(part.text)) &&
        (unread.length ? separate || joined : true)
      return {
        shown,
        unread,
        joined: !!joined,
        // The value is built as the module loads, before the app has a class map.
        loadTime: target !== null && access === null,
        fix: !written
          ? null
          : (fixer) => {
              // A JSX attribute's string becomes an expression, which stands in braces.
              const expression = replacementFor(target, access.text, parts, joined, merges)
              const edits = [
                fixer.replaceText(target.node, target.jsx ? `{${expression}}` : expression),
              ]
              if (access.declaration)
                edits.push(
                  fixer.insertTextBeforeRange(access.declaration.range, access.declaration.text),
                )
              if (access.addImport) edits.push(importFix(fixer))
              return edits
            },
      }
    }

    /**
     * The node an expression may replace, where the string stands: the literal itself, or a
     * template with no hole as a whole. A template with holes is read part by part and stays.
     *
     * @param {import('estree').Node} node - The string literal or template quasi.
     * @returns {{ node: import('estree').Node, jsx: boolean } | null} The node, and whether it is
     *   a JSX attribute's string (an expression there needs braces); or `null`.
     */
    function literalTargetOf(node) {
      if (node.type !== 'Literal' && node.type !== 'TemplateElement') return null
      const target = node.type === 'TemplateElement' ? node.parent : node
      if (
        target.type !== 'Literal' &&
        (target.type !== 'TemplateLiteral' || target.expressions.length)
      )
        return null
      const parent = target.parent
      // `('p-4') as const` may hold a literal only, and a tagged template keeps its template.
      if (
        parent.type === 'TSTypeAssertion' ||
        parent.type === 'TaggedTemplateExpression' ||
        (parent.type === 'TSAsExpression' && /\bas\s+const\s*$/.test(sourceCode.getText(parent)))
      )
        return null
      return { node: target, jsx: parent.type === 'JSXAttribute' && parent.value === target }
    }

    /**
     * The whitespace that joins a string to a value beside it, where the string is text in a list
     * built by joining values: an operand of `+` (`cm.textSize('sm') + ' text-primary'`,
     * `'p-4 ' + tone`), or what an appending assignment adds (`el.className += ' p-4'`). The
     * whitespace at such an edge is what separates the last class before it from the first after
     * it: a call written in the string's place has none, so it stays as text of its own.
     *
     * @param {import('estree').Node} target - The string literal, or a template with no hole.
     * @param {string} text - The string as written.
     * @returns {{ leading: string, trailing: string } | null} The whitespace at each joined edge; or
     *   `null` when no value is joined to the string by its own whitespace.
     */
    function joinedTextOf(target, text) {
      let leading = ''
      let trailing = ''
      // Whether each edge of the string is still an edge of the value built around it.
      let leftOpen = true
      let rightOpen = true
      for (let n = target, p = n.parent; p && (leftOpen || rightOpen); n = p, p = p.parent) {
        // `cm.cn('p-4 ' + tone)` joins the same way; a call that computes with the text does not.
        // `base + ' p-4 ' + tone`: the string's start meets `base`, its end meets `tone`.
        if (p.type === 'BinaryExpression' && p.operator === '+') {
          if (p.left === n) {
            if (rightOpen) trailing = /\s+$/.exec(text)?.[0] ?? ''
            rightOpen = false
          } else {
            if (leftOpen) leading = /^\s+/.exec(text)?.[0] ?? ''
            leftOpen = false
          }
        } else if (p.type === 'AssignmentExpression' && p.operator === '+=' && p.right === n) {
          // The string is added to what is there: its start meets the end of that.
          if (leftOpen) leading = /^\s+/.exec(text)?.[0] ?? ''
          break
        } else if (!VALUE_WRAPPERS.has(p.type)) break
      }
      return leading || trailing ? { leading, trailing } : null
    }

    /** Whitespace as a string of its own; a newline or a tab inside it is written as an escape. */
    const whitespaceText = (text) =>
      /^[\t ]*$/.test(text) ? `'${text}'` : JSON.stringify(text).replace(/^"|"$/g, "'")

    /** Whether a variable is the class map: a parameter, or bound to `getClassMap()`. */
    const boundToClassMap = (variable) =>
      variable.defs.some(
        (def) =>
          def.type === 'Parameter' ||
          (def.type === 'Variable' &&
            def.node.init &&
            /^getClassMap\(\)$/.test(sourceCode.getText(def.node.init))),
      )

    /** The variable a name is bound to in the innermost scope that binds it. */
    const bindingOf = (scope, name) => {
      for (let at = scope; at; at = at.upper) {
        const bound = at.set.get(name)
        if (bound) return bound
      }
      return undefined
    }

    /**
     * How to reach the class map where the string is evaluated.
     *
     * `cm` where that name is bound to the map already, inside the hook's callback if the string is
     * in one: a callback that used a `cm` bound outside it would depend on that name. Else, inside
     * a function, a `cm` the fix declares at the top of the outermost function around the string
     * that is not a hook's callback, which then stands for every string in it; inside a hook's
     * callback with a block body it is declared there, where that callback's dependencies are
     * read; else `getClassMap()` itself, where something defers the call but gives no place to
     * declare a name (an instance field, an arrow that returns an expression). A value the module
     * builds as it loads has no class map yet, and `getClassMap()` throws there: the map cannot be
     * reached.
     *
     * @param {import('estree').Node} node - The node to replace.
     * @returns {{ text: string, addImport: boolean, outOfScope?: boolean, declaration?: { range: [number, number], text: string } } | null}
     *   How a call is written, whether the import of `getClassMap` must be added, and the edit that
     *   declares `cm`; `outOfScope` where the node is outside the script's scopes (a template), so
     *   the name is for the message only; or `null` when the map cannot be reached.
     */
    function accessAt(node) {
      let scope
      try {
        scope = sourceCode.getScope(node)
      } catch (_error) {
        return { text: 'cm.', addImport: false, outOfScope: true }
      }
      let home = null
      // The hook's callback the string is in, if it is in one.
      let boundary = null
      // Whether anything on the way out defers the call to when the app is running.
      let deferred = false
      for (let at = scope; at; at = at.upper) {
        if (at.type === 'function' || at.type === 'arrow') {
          deferred = true
          if (at.block.body.type === 'BlockStatement') home = at
          // A hook's callback is where its dependencies are read: the map is read inside it, unless
          // the callback lists `cm` among its dependencies, and so names the one it reads.
          if (hookCallback(at.block) && !listsClassMap(hookCallOf(at.block))) {
            boundary = at
            break
          }
        } else if (at.type === 'class-field-initializer') {
          // An instance field is set once the app is running; a static field's initializer runs as
          // the module loads, like the module's top level.
          if (staticFieldOf(at.block) && !deferred) return null
          deferred = true
          break
        } else if (
          at.type === 'class-static-block' ||
          at.type === 'tsEnum' ||
          at.type === 'tsModule'
        ) {
          // A static block, an enum's members and a namespace's body run as the module loads.
          if (!deferred) return null
          break
        }
      }
      const bound = bindingOf(scope, 'cm')
      const mapBound = !!bound && boundToClassMap(bound)
      // A `cm` is the one to use where it is declared before the string and, in a hook's callback,
      // inside that callback. A `cm` declared further down is in its dead zone here, and hides any
      // outer one. A module that reads the map as it loads already does: a string of its top level
      // keeps to the map it asked for.
      const declaredFor = (id) =>
        id.range[1] <= node.range[0] && id.range[0] > (boundary?.block.range[0] ?? -1)
      if (mapBound && bound.identifiers.every(declaredFor)) return { text: 'cm.', addImport: false }
      if (!deferred) return null
      const addImport = !bindingOf(scope, 'getClassMap')
      // A `cm` of another kind, or one declared further down, is not shadowed. The class map bound
      // outside a hook's callback is: the callback declares its own, or it would depend on that name.
      const outside = (id) => !!boundary && id.range[0] < boundary.block.range[0]
      const shadowable = !bound || (mapBound && bound.identifiers.every(outside))
      const declaration = home && shadowable ? declarationIn(home) : null
      return declaration
        ? { text: 'cm.', addImport, declaration }
        : { text: 'getClassMap().', addImport }
    }

    /**
     * The hook call that takes a function as its callback (`useEffect(() => { … }, [])`), named
     * as React's rules name hooks. The callback is then the place its dependencies are read from.
     *
     * @param {import('estree').Node} fn - The function node.
     * @returns {import('estree').Node | undefined} The call, or undefined.
     */
    function hookCallOf(fn) {
      let outer = fn
      while (
        WRAPPERS.has(outer.parent?.type) &&
        (outer.parent.expression === outer || outer.parent.type === 'ChainExpression')
      )
        outer = outer.parent
      const call = outer.parent
      return call.type === 'CallExpression' &&
        call.arguments.includes(outer) &&
        HOOK_NAME.test(calleeInfo(call).name)
        ? call
        : undefined
    }

    /** Whether a function is the callback a hook call takes (`useEffect(() => { … }, [])`). */
    const hookCallback = (fn) => hookCallOf(fn) !== undefined

    /** Whether a hook call's dependency list names `cm` (`useMemo(() => {…}, [cm])`). */
    const listsClassMap = (call) =>
      !!call &&
      call.arguments.some(
        (argument) =>
          argument.type === 'ArrayExpression' &&
          argument.elements.some(
            (element) => element?.type === 'Identifier' && element.name === 'cm',
          ),
      )

    /** Whether the class field around a node, before any function, is a static one. */
    const staticFieldOf = (node) => {
      for (let p = node; p; p = p.parent) {
        if (FIELD_TYPES.has(p.type)) return p.static
        if (FUNCTION_TYPES.has(p.type)) return false
      }
      return false
    }

    /**
     * The edit that declares `cm` at the top of a function, after the directives that must come
     * first, as a component writes it.
     *
     * @param {import('eslint').Scope.FunctionScope} home - The function scope to declare it in.
     * @returns {{ range: [number, number], text: string } | null} The edit; or `null` when the
     *   function refers to a `cm` nothing declares, which is not the class map's to shadow.
     */
    function declarationIn(home) {
      // `through` lists every reference the function does not declare itself, resolved further out
      // or nowhere at all; only the ones resolved nowhere name a global.
      if (
        home.through.some((reference) => reference.identifier.name === 'cm' && !reference.resolved)
      )
        return null
      const first = home.block.body.body.find((statement) => !isDirective(statement))
      if (!first) return null
      const declaration = `const cm = getClassMap()${usesSemis() ? ';' : ''}`
      const line = sourceCode.text.lastIndexOf('\n', first.range[0]) + 1
      const before = sourceCode.text.slice(line, first.range[0])
      // On a line of its own the first statement shows the indentation; a statement that shares
      // its function's line gets a line of its own.
      return /^\s*$/.test(before)
        ? { range: [first.range[0], first.range[0]], text: `${declaration}\n${before}` }
        : { range: [first.range[0], first.range[0]], text: `\n  ${declaration}\n` }
    }

    /** A string expression statement at the top of a body, which must stay first (`'use client'`). */
    const isDirective = (statement) =>
      statement.type === 'ExpressionStatement' &&
      statement.expression.type === 'Literal' &&
      typeof statement.expression.value === 'string'

    /** Whether the file ends its statements with semicolons, as the first one that says shows. */
    function usesSemis() {
      const statement = sourceCode.ast.body.find(
        (node) =>
          node.type === 'ImportDeclaration' ||
          node.type === 'VariableDeclaration' ||
          node.type === 'ExpressionStatement',
      )
      return !!statement && /;\s*$/.test(sourceCode.getText(statement))
    }

    /**
     * The expression that stands where the string stood: each class its own call, and the names
     * that stay as text as strings of their own. An argument of a composer becomes the calls as
     * separate arguments (the composer merges them as it merged the string's classes); anywhere
     * else one call stands alone, and several parts are the arguments of the composer the class map
     * answers, as a component writes them, or, where that composer would change the list, a list
     * joined as it stood (`[cm.a(), cm.b()].join(' ')`). A string joined to a value beside it keeps
     * the whitespace that joins them, as text on that side: `cm.sp('p', 4) + ' ' + tone`.
     *
     * @param {{ node: import('estree').Node, jsx: boolean } | null} target - The node to replace.
     * @param {string} access - How to reach the class map: `cm.` or `getClassMap().`.
     * @param {{ call?: string, text?: string }[]} parts - The calls and the names that stay.
     * @param {{ leading: string, trailing: string } | null} joined - The whitespace that joins the
     *   string to a value beside it, if any.
     * @param {boolean} merges - Whether the composer would change this list.
     * @returns {string} The expression, without the braces a JSX attribute needs.
     */
    function replacementFor(target, access, parts, joined = null, merges = false) {
      const separate = target ? composerArguments(target.node, parts) : null
      const text = (part) => (part.call ? access + part.call : quoted(part.text))
      const list = parts.map(text)
      let expression = separate
        ? list.join(', ')
        : parts.length === 1
          ? list[0]
          : merges
            ? `[${list.join(', ')}].join(' ')`
            : `${access}cn(${list.join(', ')})`
      if (!joined) return expression
      const whole = [
        joined.leading && whitespaceText(joined.leading),
        expression,
        joined.trailing && whitespaceText(joined.trailing),
      ]
        .filter(Boolean)
        .join(' + ')
      // Under a type assertion (`'p-4 ' as string`), the list is parenthesized to stay what is
      // asserted. A condition or a logical expression needs none: `+` binds tighter than its
      // operator, so each branch is joined where the branch stands.
      return target.node.parent.type.startsWith('TS') ? `(${whole})` : whole
    }

    /**
     * The parts as arguments of their own for the composer call that takes the string, when each
     * can be one: a call, or a run of names as a string of its own.
     *
     * @param {import('estree').Node} node - The string the call takes.
     * @param {{ call?: string, text?: string }[]} parts - The calls and the names that stay.
     * @returns {{ call?: string, text?: string }[] | null} The parts, or `null`.
     */
    function composerArguments(node, parts) {
      const call = node.parent
      if (call.type !== 'CallExpression' || !call.arguments.includes(node) || !takesClasses(call))
        return null
      return parts.every((part) => part.call || quoted(part.text)) ? parts : null
    }

    /** A run of class names as a string of its own, in the quotes its text allows; else `null`. */
    const quoted = (text) =>
      !text.includes("'") ? `'${text}'` : !text.includes('"') ? `"${text}"` : null

    /**
     * The edit that brings `getClassMap` into the file: next to the other names the file takes from
     * the class map's module, or as an import of its own, written the way the file writes its
     * imports.
     *
     * @param {import('eslint').Rule.RuleFixer} fixer - The rule fixer.
     * @returns {import('eslint').Rule.Fix} The edit.
     */
    function importFix(fixer) {
      const imports = sourceCode.ast.body.filter(
        (statement) => statement.type === 'ImportDeclaration',
      )
      const fromModule = imports.filter(
        (statement) =>
          statement.source.value === '@molecule/app-ui' && statement.importKind !== 'type',
      )
      const named = fromModule.find((statement) =>
        statement.specifiers.some((specifier) => specifier.type === 'ImportSpecifier'),
      )
      if (named) {
        const first = named.specifiers.find((specifier) => specifier.type === 'ImportSpecifier')
        return fixer.insertTextAfter(first, ', getClassMap')
      }
      const other = fromModule[0]
      if (other)
        return fixer.insertTextAfter(
          other.specifiers[other.specifiers.length - 1],
          ', { getClassMap }',
        )
      const quote = imports[0]?.source.raw?.[0] ?? "'"
      const line = `import { getClassMap } from ${quote}@molecule/app-ui${quote}`
      if (!imports.length) return fixer.insertTextBefore(sourceCode.ast.body[0], `${line}\n`)
      const last = imports[imports.length - 1]
      const semi = /;\s*$/.test(sourceCode.getText(last)) ? ';' : ''
      return fixer.insertTextAfter(last, `\n${line}${semi}`)
    }

    /** The class names to report in a string, or none. */
    function offendersOf(tokens, verdict) {
      if (!tokens.length) return []
      // A class position is read as the default reads it, every class name, unless only the
      // styling library's count.
      if (everyClass && verdict.kind === 'strong') return tokens
      if (!tailwindMode) return []
      // An attribute matcher names an attribute, not a class.
      if (tokens.length === 1 && ATTRIBUTE_MATCHER.test(tokens[0])) return []
      const classes = tokens.filter(isClass)
      if (!classes.length) return []
      // Where class text only may sit, every token must be a class and one must be more than a
      // plain word or a CSS keyword a style object also uses.
      if (
        verdict.kind === 'weak' &&
        (classes.length !== tokens.length ||
          !classes.some((token) => STRUCTURED.test(token) && !AMBIGUOUS_CSS.has(token)))
      )
        return []
      return classes
    }

    /**
     * Where a string is a value as it stands: the string, every expression that only combines
     * values around it (`?:`, `&&`, `||`, `??`, an array, a template, an `as`, a default), the
     * function that returns it, and the composer call that takes it. A step that computes with
     * the string instead ends the chain: another call's argument (`SIZE[size ?? 'md']`,
     * `getAttribute('class')`), a compared option, an index.
     *
     * @param {import('estree').Node} node - The string literal or template quasi.
     * @returns {{ nodes: Set<unknown>, composer: string | null }} The chain, and the composer in it.
     */
    function valueChainOf(node) {
      const nodes = new Set([node])
      let composer = null
      for (let p = node.parent; p; p = p.parent) {
        // `cm.textSize('xs') + ' text-tertiary'` appends class text to a call's result.
        if (VALUE_WRAPPERS.has(p.type) || (p.type === 'BinaryExpression' && p.operator === '+')) {
          nodes.add(p)
        } else if (FUNCTION_TYPES.has(p.type)) {
          // The string is what the function returns as it stands: its expression body.
          if (!nodes.has(p.body)) break
          nodes.add(p)
        } else if (p.type === 'ReturnStatement') {
          // A `return` hands the value to the function it belongs to, not one nested in it.
          const owner = enclosingFunction(p)
          if (!owner) break
          nodes.add(p)
          nodes.add(owner)
          p = owner
        } else if (p.type === 'CallExpression') {
          if (!takesClasses(p) || !p.arguments.some((argument) => nodes.has(argument))) break
          nodes.add(p)
          composer = calleeInfo(p).name
        } else break
      }
      return { nodes, composer }
    }

    /** The function a statement sits in, or null at the top of the file. */
    function enclosingFunction(node) {
      for (let p = node.parent; p; p = p.parent) if (FUNCTION_TYPES.has(p.type)) return p
      return null
    }

    /**
     * Where a string sits, from what it is a value of: `strong` (class text), `weak` (class text
     * only if every token says so), or `null` (never class text).
     */
    function classify(node) {
      const text = typeof node.value === 'string' ? node.value : (node.value?.cooked ?? '')
      const parent = node.parent
      // What the string is to its own parent: a key, a compared option, a case, a list lookup.
      if (parent?.type === 'Property' && parent.key === node && !parent.computed) return null
      if (
        parent?.type === 'BinaryExpression' &&
        (parent.left === node || parent.right === node) &&
        COMPARISONS.has(parent.operator)
      )
        return null
      if (parent?.type === 'SwitchCase' && parent.test === node) return null
      {
        // `['a', 'b'].includes(x)` looks a value up in a list; its strings are option values.
        const lookup =
          parent?.type === 'ArrayExpression' &&
          parent.parent?.type === 'CallExpression' &&
          parent.parent.arguments.includes(parent)
            ? parent.parent
            : parent
        if (lookup?.type === 'CallExpression' && MEMBERSHIP.has(calleeInfo(lookup).name))
          return null
      }

      // The first call that matters, from the inside out, decides what strings under it are: the
      // ClassMap's own methods take options and never classes.
      for (let n = parent; n; n = n.parent) {
        if (n.type !== 'CallExpression') continue
        const { object, name } = calleeInfo(n)
        if (isCmReceiver(object)) {
          if (name !== 'cn') return null
          break
        }
      }

      const chain = valueChainOf(node)
      // Whether the call `n` takes the string as an argument's value (`f(cond ? 'a' : 'b')`).
      const takesAsArgument = (n) => n.arguments.some((argument) => chain.nodes.has(argument))

      let proseKey = ''
      let classShapedUnderOptionKey = false
      let neverClass = false
      for (let n = parent; n; n = n.parent) {
        if (forced.has(n)) return forced.get(n)
        switch (n.type) {
          case 'Program':
            break
          case 'Property': {
            if (n.computed) continue
            const key = keyName(n.key)
            const isObjectValue = n.parent?.type === 'ObjectExpression'
            // Angular's `[class.active]="…"` names the class it toggles.
            const directive = isObjectValue ? key.match(/^\[?class\.([A-Za-z0-9_-]+)\]?$/) : null
            if (directive) return { kind: 'weak', token: directive[1] }
            // A class-named key, for the value it holds as it stands (a destructuring default too).
            // A composer's argument is class text by where it sits, whatever the name says.
            if ((STRONG_NAME.test(key) || key === 'safelist') && chain.nodes.has(n.value))
              return chain.composer ? STRONG : NAMED
            // A destructuring pattern: the binding's own name decides, further up.
            if (!isObjectValue) continue
            if (key === 'style') return null
            // An Angular inline template or stylesheet: its static `class="…"` is read as markup.
            if (!chain.composer && (key === 'template' || key === 'styles')) return null
            if (chain.composer) continue
            if (PROSE_KEYS.has(key) || OPTION_KEYS.has(key)) {
              // `{ error: 'bg-error' }` and `{ bg: 'bg-cyan-500/15' }` are class maps, so a value
              // shaped like a class list stays a candidate, unless the key names an identifier
              // (`id: 'p-1'`) or a CSS property (`display: 'inline-table'`).
              if (
                chain.nodes.has(n.value) &&
                isClassList(text) &&
                !NEVER_CLASS_KEYS.has(key) &&
                !CSS_PROP_KEYS.has(key)
              )
                classShapedUnderOptionKey = true
              else neverClass = true
              if (!proseKey) proseKey = key
            }
            continue
          }
          case 'CallExpression': {
            const { object, name } = calleeInfo(n)
            if (takesAsArgument(n)) {
              if (name === 'setAttribute') {
                const [attribute] = n.arguments
                // The attribute's name is an option; only the value of `class` is class text.
                if (attribute === node) return null
                return attribute?.type === 'Literal' && attribute.value === 'class' ? STRONG : null
              }
              if (CLASS_LIST_METHODS.has(name) && /classList$/.test(object))
                // `toggle(name, force)`: only the first argument is a class.
                return name !== 'toggle' || chain.nodes.has(n.arguments[0]) ? STRONG : null
              if (
                name === 'contains' &&
                /classList$/.test(object) &&
                chain.nodes.has(n.arguments[0])
              )
                return WEAK
              if (SELECTORS.has(name)) return { ...WEAK, selector: true }
              if (isTest && (ASSERT_CLASS.has(name) || ASSERT_VALUE.has(name))) {
                if (ASSERT_CLASS.has(name) || classSubject(n)) return STRONG
                return isClassList(text) &&
                  !isRecordIdString(text) &&
                  !ID_SUBJECT.test(assertionSubject(n)) &&
                  !STYLE_SUBJECT.test(assertionSubject(n))
                  ? WEAK
                  : null
              }
            }
            if (PROSE_CALLS.has(name)) {
              // it('name', () => { … }): the call's own text is prose; a class list held inside the
              // test body only may be class text.
              return isTest &&
                !neverClass &&
                insideCallbackOf(node, n) &&
                isClassList(text) &&
                !isRecordIdString(text)
                ? WEAK
                : null
            }
            continue
          }
          case 'JSXAttribute': {
            const attribute = n.name?.name ?? ''
            const isClassAttribute =
              attribute === 'class' || attribute === 'className' || STRONG_NAME.test(attribute)
            if (isClassAttribute) {
              // The string is the attribute, or what its expression is as it stands.
              const expression =
                n.value?.type === 'JSXExpressionContainer' ? n.value.expression : null
              if (n.value !== node && !(expression && chain.nodes.has(expression))) return null
              // `class`, `className`: an element's class list. Any other such name is a prop a
              // component is given, known for its name only.
              return attribute === 'class' || attribute === 'className' ? STRONG : NAMED
            }
            if (attribute === 'style' || attribute === 'dangerouslySetInnerHTML') return null
            // A colour or tone prop given a raw class list (`accentColor="border-primary"`).
            return !chain.composer &&
              TONE_ATTR.test(attribute) &&
              isClassList(text) &&
              !isRecordIdString(text)
              ? WEAK
              : null
          }
          case 'PropertyDefinition':
          case 'TSAbstractPropertyDefinition':
          case 'AccessorProperty':
            if (!n.computed && STRONG_NAME.test(keyName(n.key)) && chain.nodes.has(n.value))
              return chain.composer ? STRONG : NAMED
            continue
          case 'VariableDeclarator': {
            // Only what a binding holds as it stands is what its name describes.
            if (!chain.nodes.has(n.init)) continue
            const name = n.id?.type === 'Identifier' ? n.id.name : patternPropertyName(node, n)
            if (STRONG_NAME.test(name)) return chain.composer ? STRONG : NAMED
            if (WEAK_NAME.test(name)) return WEAK
            continue
          }
          case 'FunctionDeclaration':
          case 'FunctionExpression':
          case 'ArrowFunctionExpression':
            // A parameter's default value is bound to the parameter's own name.
            if (node.range[0] < n.body.range[0]) {
              const name = patternPropertyName(node, n)
              if (STRONG_NAME.test(name)) return NAMED
              if (WEAK_NAME.test(name)) return WEAK
            } else if (
              n.type === 'FunctionDeclaration' &&
              STRONG_NAME.test(n.id?.name ?? '') &&
              chain.nodes.has(n)
            ) {
              // A class-named function returns class text.
              return chain.composer ? STRONG : NAMED
            }
            continue
          case 'AssignmentExpression':
            if (
              (n.operator === '=' || n.operator === '+=') &&
              n.left.type === 'MemberExpression' &&
              !n.left.computed &&
              (n.left.property.name === 'className' || n.left.property.name === 'class') &&
              chain.nodes.has(n.right) &&
              // `RENAMES.className = 'class'` fills a constant table; an element is lowercase.
              !/^[A-Z][A-Z0-9_]+$/.test(sourceTextOf(n.left.object))
            )
              return STRONG
            continue
          // A module's path is never class text; a declaration an export wraps still is judged.
          case 'ImportDeclaration':
          case 'ExportNamedDeclaration':
          case 'ExportAllDeclaration':
            if (n.source === node || n.attributes?.includes(node)) return null
            continue
          case 'ImportExpression':
            // `import(source, { with: { … } })`: the path is not class text; the options may be.
            if (n.source === node) return null
            continue
          case 'TSLiteralType':
          case 'TSExternalModuleReference':
          case 'TSEnumMember':
          case 'InterfaceDeclaration':
          case 'TSTypeAliasDeclaration':
          case 'TSTypeParameterDeclaration':
          case 'TSTypeReference':
          case 'TSClassImplements':
          case 'TSInterfaceHeritage':
            return null
          default:
            continue
        }
        break
      }
      // Reached the top of the file under no class name and no composer.
      if (classShapedUnderOptionKey) return WEAK
      if (proseKey) return null
      if (chain.composer) return STRONG
      return WEAK
    }

    /** The key of the destructured property a value is the default of, else ''. */
    function patternPropertyName(node, boundary) {
      for (let p = node.parent; p && p !== boundary; p = p.parent)
        if (p.type === 'Property' && p.parent?.type === 'ObjectPattern') return keyName(p.key)
      return ''
    }

    /** Whether `expect(<subject>).<matcher>` is a statement about class names. */
    function classSubject(matcher) {
      let callee = matcher.callee
      while (callee.type === 'MemberExpression') callee = callee.object
      return (
        callee.type === 'CallExpression' &&
        callee.arguments.some((argument) => /class|\bcls\b/i.test(sourceCode.getText(argument)))
      )
    }

    /** The text of the `expect(<subject>)` argument, '' when there is none. */
    function assertionSubject(matcher) {
      let callee = matcher.callee
      while (callee.type === 'MemberExpression') callee = callee.object
      return callee.type === 'CallExpression' && callee.arguments[0]
        ? sourceCode.getText(callee.arguments[0])
        : ''
    }

    /** Whether the string is inside a callback the call takes, rather than the call's own text. */
    function insideCallbackOf(node, call) {
      for (let p = node.parent; p && p !== call; p = p.parent)
        if (p.type === 'ArrowFunctionExpression' || p.type === 'FunctionExpression') return true
      return false
    }

    /** A static `class="…"` in a string is markup, and its value is class text; markup is read, never rewritten. */
    function reportTemplateAttributes(node, text) {
      if (!text.includes('class="')) return
      for (const match of text.matchAll(STATIC_CLASS_ATTRIBUTE)) {
        // `class="{{ expr }}"` is a binding, not a class list.
        if (match[1].includes('{{')) continue
        check(node, match[1], { ...STRONG, markup: true })
      }
    }

    const visitors = {
      Literal(node) {
        if (typeof node.value !== 'string') return
        check(node, node.value, classify(node))
        reportTemplateAttributes(node, node.value)
      },
      TemplateLiteral(node) {
        for (const quasi of node.quasis) {
          const text = quasi.value.cooked ?? quasi.value.raw
          if (text.trim()) check(quasi, text, classify(quasi))
          reportTemplateAttributes(node, text)
        }
        if (!tailwindMode || !node.expressions.length) return
        const verdict = classify(node)
        if (!verdict) return
        // Interpolation glued into a token builds a class name: `text-${size}`, `hover:${state}`,
        // `w-[${width}px]`.
        const quasis = node.quasis
        for (let i = 0; i < node.expressions.length; i++) {
          const prev = quasis[i].value.cooked ?? ''
          const next = quasis[i + 1].value.cooked ?? ''
          const gluedLeft = prev.length > 0 && !/\s$/.test(prev)
          const gluedRight = next.length > 0 && !/^\s/.test(next)
          if (!gluedLeft && !gluedRight) continue
          const tail = gluedLeft ? (prev.match(/([A-Za-z0-9_[\]/.:-]+)$/) || ['', ''])[1] : ''
          const head = gluedRight ? (next.match(/^([A-Za-z0-9_[\]/.:-]+)/) || ['', ''])[1] : ''
          if (!(/[:-]$/.test(tail) || /^[-:[\]/]/.test(head) || /\[$/.test(prev))) continue
          // Where class text only may sit, the text before the hole must start a real utility and
          // the value must be a class parameter: `row-${id}` is an id, `text-${size}` a class.
          if (
            verdict.kind === 'weak' &&
            !(
              oracle.isUtilityPrefix(tail) &&
              !tail.endsWith(':') &&
              classParamLike(sourceCode.getText(node.expressions[i]))
            )
          )
            continue
          context.report({
            node,
            messageId: 'built',
            data: { text: `${tail}\${…}${head}`, fragment: `${tail}\${…}${head}` },
          })
        }
      },
      // Svelte: `class="a b"`, `class={expression}` (the attribute's value is the expression).
      SvelteAttribute(node) {
        if (node.key?.name !== 'class') return
        const values = Array.isArray(node.value) ? node.value : node.value ? [node.value] : []
        for (const value of values) {
          if (value.type === 'SvelteLiteral') check(value, value.value, STRONG)
          else forced.set(value, STRONG)
        }
      },
      // Svelte: `class:list={…}` and `class={…}` take an expression; `class:foo={…}` names a class.
      SvelteDirective(node) {
        if (node.kind !== 'Class') return
        const name = node.key?.name?.name
        if (name === 'list' || name === 'class') forced.set(node, STRONG)
        else if (name && tailwindMode && isClass(name)) report(node.key, 'tailwind', name)
      },
      // Svelte: `style:prop={…}` sets a style, and its value's words are never class text.
      SvelteStyleDirective(node) {
        forced.set(node, null)
      },
      // Vue: `class="a b"`, and `:class="expression"` (a VAttribute whose key is a directive).
      // A parent is visited before its value, so the value's strings find the mark below.
      VAttribute(node) {
        const key = node.key
        if (key.type === 'VIdentifier' && key.name === 'class' && node.value?.type === 'VLiteral')
          check(node.value, node.value.value, STRONG)
        if (
          key.type === 'VDirectiveKey' &&
          key.name?.name === 'bind' &&
          key.argument?.name === 'class' &&
          node.value?.type === 'VExpressionContainer'
        )
          forced.set(node.value, STRONG)
      },
    }

    // A Vue single-file component keeps its template in a second tree, which the parser visits
    // only through this helper.
    const { defineTemplateBodyVisitor } = sourceCode.parserServices
    return defineTemplateBodyVisitor
      ? defineTemplateBodyVisitor(
          {
            VAttribute: visitors.VAttribute,
            Literal: visitors.Literal,
            TemplateLiteral: visitors.TemplateLiteral,
          },
          visitors,
        )
      : visitors
  },
}
