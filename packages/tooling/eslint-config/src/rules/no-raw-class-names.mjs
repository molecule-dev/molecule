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
 *   - a value under an option key (`{ error: 'bg-error' }`, `{ base: 'flex gap-4' }`,
 *     `accentColor="…"`, `{ color: 'text-violet-300' }`) and a free string (`{ success: 'bg-success' }`
 *     in a tone map), where the build turns every token into CSS, a bare word beside a utility
 *     included; a bare word alone is never read there;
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
 * - every token of the string is a class the workspace's build turns into CSS, so the calls return
 *   the same text, whatever the string is used for. A bare word that only a name vouches for
 *   (`'transition'`, returned by a function named for a class) is named and never written, since a
 *   value of another kind can share its spelling. Never markup, never a selector, never a test
 *   file;
 * - it is a literal, or a template with no hole; a tagged template keeps it. A literal under an
 *   assertion of `const` is replaced as that assertion. A template with holes whose holes stand
 *   apart from the text around them is one list, written as the parts the template joined
 *   (`[cm.flex(), size, cm.sp('p', 4)].join(' ')`; whitespace other than one space stays as text of
 *   its own). A hole stands apart too where its own value begins, or ends, with whitespace or with
 *   nothing (`p-4${on ? ' mt-2' : ''}`), and the text beside it is joined to it by a sum, as the
 *   template joined them. Any other hole glued into a word builds a class name, and is left to its
 *   parts;
 * - the class map is reachable where the string is evaluated: `cm` where that name is bound to
 *   the map, else a `cm` the fix declares at the top of the outermost function around the string
 *   (`const cm = getClassMap()`, imported when the file lacks it), which stands for every string
 *   in that function. Where something defers the call but gives no place for the declaration (an
 *   instance field, an arrow that returns an expression), the calls are made on `getClassMap()`.
 *   At the top of a module, and in a static field's initializer, no call can stand: the module runs
 *   before the app has bonded a map, and `getClassMap()` throws there. The property of an object
 *   literal becomes a getter (`{ get error() { return getClassMap().bgColor('error') } }`), which
 *   runs when the value is first read, where nothing reads it sooner: the literal is what a
 *   module-level declaration or a class field holds, and no code at the top of the module reads
 *   what the declaration holds. A constant the module declares for its own use becomes a function
 *   (`const focusRing = () => getClassMap().outline()`), and each read of it in the module a call
 *   (`focusRing()`); a list of such strings holds a function an element at a time, where it is read
 *   an element at a time (its length may be read too, which stays the same). Anything else there
 *   is named and left.
 *
 * An argument of a composer (`cm.cn(cm.card, 'gap-4 p-4')`) becomes the calls as separate
 * arguments; any other string becomes one call, or the arguments of the class map's own composer
 * (`cm.cn(cm.flex(), cm.gap(4))`), as a component writes them. The app's own class names stay as
 * text beside the calls. A class the map has no call for is named on its own; its string is
 * rewritten only inside a composer, where each part becomes an argument of its own, so what is
 * left to report is that class alone.
 *
 * A list joined from an array is class text by what it is joined into, and each of its parts is
 * written where it stands: `[cond ? 'p-4' : '', 'flex'].join(' ')`, `[…].filter(Boolean).join(' ')`,
 * `items.map((item) => 'p-4')`. Found 2026-12-08: the call that joined the list ended the rule's
 * view of what the value held, so such a list under a `className` never reported, and a class left
 * as text inside one was never reported again.
 *
 * A string joined to a value beside it keeps the whitespace that joins them, as text of its own
 * (`'p-4 ' + tone` becomes `cm.sp('p', 4) + ' ' + tone`; `el.className += ' p-4'` becomes
 * `el.className += ' ' + cm.sp('p', 4)`): a call has no edge to keep, and without the space the
 * last class of one value and the first of the next become one word. There the string is a list of
 * a composer's own, so a class with no call stays as an argument beside the calls. Found
 * 2026-12-08: the rewrite of the flagship apps joined `tabular-nums` to `text-surface` in 141
 * places, and only the browser comparison of the built apps saw it. The same day, in a string
 * inside a template's hole (`object-cover${isLast ? ' blur-[2px] brightness-50' : ''}`), which
 * the comparison did not see: the state that shows it is not on a route it visits. So a hole of a
 * template and an element of a list keep the whitespace of each edge that has something beside it.
 *
 * A member that returns several classes (`cm.hideScrollbar`) is read where all of them stand in
 * one class list: the list `[scrollbar-width:none] [&::-webkit-scrollbar]:hidden` is that call, and
 * a class written beside them that no browser in use honours (`[-ms-overflow-style:none]`) goes
 * with them. Which members those are comes from `foldClassPhrases` in the same settings.
 *
 * A class that draws nothing on its own (`transform`, a switch of Tailwind 3) is left out of the
 * calls. Alone in a string, the string is emptied; beside names that are not classes of the build
 * (`'glass-panel transform'`), or in the text of a template between its holes, it is taken out of
 * the string as the string is written. Found 2026-12-08: three strings of one flagship app held
 * `transform` beside a name of the app's own, and had no fix.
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

/**
 * Whether a receiver is the ClassMap, by its final identifier: `cm`, `this.cm`, `getClassMap()`; or
 * the same members under a condition (`cm.when({ on: 'hover' })`), whose calls take the same
 * arguments. An argument of either is a typed value (`bgColor('border-secondary')` names a colour,
 * though the same two words are a class), never class text.
 */
const isCmReceiver = (object) => {
  const text = String(object || '').replace(/(?:\.when\(\))+$/, '')
  const match = text.match(/(?:^|\.)([A-Za-z_$][\w$]*)(?:\(\))?$/)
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
      rawDeferred:
        'CSS class "{{text}}" is written as text in a value the module builds as it loads, before the app has a class map. Write {{calls}} instead: a function, called where the value is used. Only ClassMap bond packages may contain class names (molecule AGENTS.md Rule 5).',
      tailwindDeferred:
        'Tailwind class "{{text}}" is written as text in a value the module builds as it loads, before the app has a class map. Write {{calls}} instead: a function, called where the value is used. Class names belong only in the Tailwind bond packages (molecule AGENTS.md Rule 5).',
      tailwindPartly:
        'Tailwind class "{{text}}" is written as text, and the class map has no call that returns it: add one to UIClassMap in @molecule/app-ui and the ClassMap bonds. The other classes of its string are {{calls}}.',
      built:
        'A class name is built from text here ({{fragment}}). Pass typed values to a ClassMap method instead, such as cm.gap(n), never `gap-${n}` (molecule AGENTS.md Rule 5).',
      appColour:
        'Tailwind class "{{text}}" is written as text, and names a colour this app defines ({{colours}}) that is not declared for the type checker. Declare it in `src/app-colors.d.ts`: `export {}` and `declare module \'@molecule/app-ui\' { interface AppColors { {{declare}} } }`. The fix then writes the call.',
      appFont:
        'Tailwind class "{{text}}" is written as text, and names a font family ({{fonts}}) that is not declared for the type checker. Declare it in `src/app-fonts.d.ts`: `export {}` and `declare module \'@molecule/app-ui\' { interface AppFonts { {{declare}} } }`. The fix then writes the call.',
      drawsNothing:
        'Class "{{text}}" is written as text, and draws nothing: it is a switch of Tailwind 3, which Tailwind 4 needs for nothing, as each transform and filter utility now stands on its own. Remove it. Only ClassMap bond packages may contain class names (molecule AGENTS.md Rule 5).',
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
    // The font families the tokens name that the app has not declared for the type checker.
    const undeclaredFonts = context.settings['molecule-local']?.undeclaredFonts
    // Whether a class draws nothing on its own (`transform`, a switch of Tailwind 3): no call
    // returns it, and the fix leaves it out.
    const drawsNothing = context.settings['molecule-local']?.drawsNothing ?? (() => false)
    // Whether the class map's composer leaves a list of classes as it stands, when the workspace
    // has that reading; where it does not say, nothing merges and the composer only joins.
    const composerKeeps = context.settings['molecule-local']?.composerKeeps
    // The classes a member returns as several of them (`cm.hideScrollbar`), where the workspace
    // has that reading: a list with all of them in it has them as the one text that stands for the call.
    const foldClassPhrases = context.settings['molecule-local']?.foldClassPhrases
    if (tailwindMode && !oracle?.isClass) {
      throw new Error(
        "molecule-local/no-raw-class-names is set to classes: 'tailwind' without a Tailwind oracle. Load one with loadTailwindOracle and pass it as settings['molecule-local'].tailwind, or build the config with moleculeEslintConfig.",
      )
    }
    const sourceCode = context.sourceCode
    const isTest = TEST.test(context.filename) || TEST.test(context.physicalFilename)
    /** Nodes whose whole value is class text (a template's `class={…}` expression). */
    const forced = new WeakMap()
    /**
     * The strings judged to a report of their own while a template with holes was read as one
     * list: when it is not, each of its parts is judged again, and these are not reported twice.
     */
    const ownReport = new WeakSet()
    const STRONG = { kind: 'strong' }
    const WEAK = { kind: 'weak' }
    // Class text by the name of what holds it (`chipClass`, `function tileClass()`). A name says
    // what a value is for, and a value of another kind can share a class's spelling: `'transition'`
    // returned by a function named for a class is a state's name in one app.
    const NAMED = { kind: 'strong', named: true }

    const isClass = (token) =>
      // The classes a member returns as several of them are one where the call that returns them is.
      /\s/.test(token)
        ? typeof classCallSource === 'function' && classCallSource(token) !== null
        : (oracle?.isClass(token) ?? false)
    /**
     * The class names of a list, each phrase of several classes as the one text that stands for its
     * call, where they all stand in the list.
     *
     * @param {string[]} tokens - The class names, in order.
     * @returns {string[]} The class names of the list as it is read.
     */
    const fold = (tokens) =>
      typeof foldClassPhrases === 'function' ? foldClassPhrases(tokens).map(String) : tokens
    // Whether a loosely placed string looks like a class list: with the workspace's own build to
    // ask, every token a class that build turns into CSS (a bare word like `flex` beside a utility
    // is one); without one, every token shaped like a utility.
    const looksLikeClassList = (value) =>
      tailwindMode ? value.trim().split(/\s+/).every(isClass) : isClassList(value)

    /**
     * What a string is as class text: the classes to report and their kind. `null` when it is no
     * class text to report, and `'reported'` when it had a report of its own (a class name built
     * from text, markup, a selector, a colour not yet declared).
     *
     * @param {import('estree').Node} node - The string literal, template or template quasi.
     * @param {string} text - The string as written.
     * @param {object} verdict - Where the string was found to be class text.
     * @returns {{ tokens: string[], offenders: string[], shown: string, kind: 'raw' | 'tailwind' } | 'reported' | null}
     */
    function judge(node, text, verdict) {
      const trimmed = text.trim()
      if (!trimmed || !verdict) return null
      const own = () => {
        ownReport.add(node)
        return 'reported'
      }
      if (verdict.token) {
        if (tailwindMode && isClass(verdict.token)) report(node, 'tailwind', verdict.token)
        return own()
      }
      // A long or multi-line string where class text only may sit is prose or markup.
      if (verdict.kind === 'weak' && (trimmed.length > 400 || /\n/.test(trimmed))) return null
      const tokens = verdict.selector
        ? selectorTokens(trimmed)
        : fold(trimmed.split(/\s+/).filter(Boolean))
      const offenders = offendersOf(tokens, verdict)
      if (!offenders.length) return null
      const shown = tailwindMode ? offenders.join(' ') : trimmed
      if (allow.has(trimmed) || allow.has(shown)) return null
      const kind = tailwindMode && offenders.every(isClass) ? 'tailwind' : 'raw'
      // Inside markup and a selector even the calls are not named: no call stands in their place.
      if (verdict.markup || verdict.selector) {
        report(node, kind, shown)
        return own()
      }
      // A colour or font family the app has not declared would not compile as a call: report all
      // independent remedies on this node in a single pass (undeclared colours, undeclared fonts,
      // draws-nothing tokens, supported utilities, and genuinely unsupported tokens) without
      // attaching an autofix.
      const undeclared =
        typeof undeclaredColours === 'function' ? undeclaredColours(offenders) : null
      const undeclaredFamilies =
        typeof undeclaredFonts === 'function' ? undeclaredFonts(offenders) : null
      if (undeclared?.length || undeclaredFamilies?.length) {
        if (undeclared?.length) {
          context.report({
            node,
            messageId: 'appColour',
            data: {
              text: shown,
              colours: undeclared.map((colour) => `'${colour}'`).join(', '),
              declare: undeclared.map((colour) => `'${colour}': true`).join('; '),
            },
          })
        }
        if (undeclaredFamilies?.length) {
          context.report({
            node,
            messageId: 'appFont',
            data: {
              text: shown,
              fonts: undeclaredFamilies.map((family) => `'${family}'`).join(', '),
              declare: undeclaredFamilies
                .map((family) => (/^[A-Za-z_$][\w$]*$/.test(family) ? family : `'${family}'`))
                .map((family) => `${family}: true`)
                .join('; '),
            },
          })
        }
        const isUndeclaredToken = (token) =>
          Boolean(
            (undeclared?.length &&
              typeof undeclaredColours === 'function' &&
              undeclaredColours([token])?.length) ||
            (undeclaredFamilies?.length &&
              typeof undeclaredFonts === 'function' &&
              undeclaredFonts([token])?.length),
          )
        const remaining = offenders.filter((token) => !isUndeclaredToken(token))
        const remainingDrawsNothing = remaining.filter(drawsNothing)
        const remainingSupported = []
        const remainingSupportedTokens = []
        const remainingUnsupported = []
        for (const token of remaining) {
          if (drawsNothing(token)) continue
          const call = typeof classCallSource === 'function' ? classCallSource(token) : null
          if (call) {
            remainingSupported.push(call)
            remainingSupportedTokens.push(token)
          } else if (isClass(token) || everyClass) {
            remainingUnsupported.push(token)
          }
        }
        if (remainingDrawsNothing.length) {
          const textNothing = remainingDrawsNothing.join(' ')
          context.report({
            node,
            messageId: 'drawsNothing',
            data: { text: textNothing, fragment: textNothing },
            fix: null,
          })
        }
        if (remainingUnsupported.length) {
          const target = literalTargetOf(node)
          const joined = target ? joinedTextOf(target.node, text) : null
          if (!isTest && remainingSupported.length && !joined) {
            let access = target
              ? accessAt(target.node)
              : node.type === 'TemplateElement'
                ? accessAt(node)
                : null
            const lazy = target && access === null ? getterFor(target) : null
            if (lazy) access = lazy.access
            const deferred = target && access === null ? deferredFor(target) : null
            if (deferred) access = deferred.access
            const reach = access?.text ?? 'cm.'
            const callsText = remainingSupported
              .map((call) => `${reach}${call.replace(/^cm\./, '')}`)
              .join(', ')
            context.report({
              node,
              messageId: 'tailwindPartly',
              data: { text: remainingUnsupported.join(' '), calls: callsText },
              fix: null,
            })
          } else {
            const unsupportedKind =
              tailwindMode && remainingUnsupported.every(isClass) ? 'tailwind' : 'raw'
            report(node, unsupportedKind, remainingUnsupported.join(' '))
          }
        } else if (remainingSupportedTokens.length) {
          const supportedKind =
            tailwindMode && remainingSupportedTokens.every(isClass) ? 'tailwind' : 'raw'
          const read = rewriteOf(node, remainingSupportedTokens, verdict.named === true, text)
          if (read?.shown) {
            context.report({
              node,
              messageId: read.deferred
                ? `${supportedKind}Deferred`
                : read.loadTime
                  ? `${supportedKind}Constant`
                  : `${supportedKind}Calls`,
              data: { text: remainingSupportedTokens.join(' '), calls: read.shown },
              fix: null,
            })
          } else {
            report(node, supportedKind, remainingSupportedTokens.join(' '))
          }
        }
        return own()
      }
      // A string of classes that each draw nothing is named for removal: the classes are taken out
      // of the string as it is written. A string on its own is left empty: with no call to write,
      // nothing stands in its place, and it drew nothing. The whitespace at an edge stays where
      // something stands beside the string.
      if (offenders.every(drawsNothing)) {
        context.report({
          node,
          messageId: 'drawsNothing',
          data: { text: shown, fragment: shown },
          fix: withoutTokens(node, offenders),
        })
        return own()
      }
      // A class that draws nothing beside names that are not classes of the build (`'glass-panel
      // transform'`): the class is taken out of the string as it is written, and the names stay.
      const nothing = offenders.filter(drawsNothing)
      if (nothing.length && offenders.filter(isClass).every(drawsNothing)) {
        context.report({
          node,
          messageId: 'drawsNothing',
          data: { text: nothing.join(' '), fragment: nothing.join(' ') },
          fix: withoutTokens(node, nothing),
        })
        return own()
      }
      return { tokens, offenders, shown, kind }
    }

    /** Judge one string that sits at `node`, found to be class text by `verdict`, and report it. */
    const check = (node, text, verdict) => {
      const judged = judge(node, text, verdict)
      if (!judged || judged === 'reported') return
      const { tokens, shown, kind } = judged
      const read = rewriteOf(node, tokens, verdict.named === true, text)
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
      // the function the value belongs in, or the fix makes the value a function of its own.
      context.report({
        node,
        messageId: read.deferred
          ? `${kind}Deferred`
          : read.loadTime
            ? `${kind}Constant`
            : `${kind}Calls`,
        data: { text: shown, calls: read.shown },
        fix: read.fix ?? null,
      })
    }

    /** Report a class list, or a class name built from text, at the node it sits on. */
    function report(node, messageId, text) {
      context.report({ node, messageId, data: { text, fragment: text } })
    }

    /**
     * Whether a string is the name the DOM is given (`classList.add('transform')`): it takes none
     * that is empty, so a fix must not empty it.
     */
    function domTakesName(node) {
      const member = node.parent?.type === 'CallExpression' ? node.parent.callee : node
      return (
        member.type === 'MemberExpression' &&
        methodCallee(member) &&
        member.object.type === 'MemberExpression' &&
        !member.object.computed &&
        member.object.property.type === 'Identifier' &&
        member.object.property.name === 'classList' &&
        ['add', 'remove', 'toggle', 'replace'].includes(member.property.name)
      )
    }

    /**
     * The fix that takes class names out of a string as the string is written, so its quotes and
     * the rest of its text stay. A name goes with the whitespace after it where text follows that;
     * last in the string, with the whitespace before it where text stands before that. The
     * whitespace at an edge of the string stays, for whatever stands beside the string.
     *
     * @param {import('estree').Node} node - The string literal, or the text of a template between its holes.
     * @param {string[]} drop - The class names to take out, as the string spells them.
     * @returns {((fixer: import('eslint').Rule.RuleFixer) => import('eslint').Rule.Fix[]) | null} The fix; `null`
     *   where the node is no string as it is written, the names are not spelled as given, or the
     *   string is a name the DOM is given (`classList.add('transform')`), which takes none that is empty.
     */
    const withoutTokens = (node, drop) => {
      if (node.type !== 'Literal' && node.type !== 'TemplateElement') return null
      if (node.type === 'Literal' && typeof node.value !== 'string') return null
      // The DOM throws on a name that is empty: there the class is left for a hand to take out.
      if (domTakesName(node)) return null
      const text = sourceCode.getText(node)
      let out = text
      for (const name of drop) {
        if (/\s/.test(name)) return null
        const word = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        // The name as a whole word: no other class name starts or continues with it.
        const at = out.search(new RegExp(`(?<![\\w!.-])${word}(?![\\w-])`))
        if (at === -1) return null
        const end = at + name.length
        const before = out.slice(0, at)
        // The whitespace after the name, where text stands past it.
        const run = out.slice(end).match(/^\s+(?=\S)/)?.[0].length ?? 0
        // What the string holds before the name, without its opening quote or a template's mark.
        const led = /\S/.test(before.replace(/^["'`{]+/, ''))
        const from = run === 0 && led ? before.search(/\s+$/) : at
        out = `${out.slice(0, from)}${out.slice(end + run)}`
      }
      return out === text ? null : (fixer) => [fixer.replaceTextRange(node.range, out)]
    }

    /**
     * A class list read into its parts: each class with a call as the call without its `cm.`, and a
     * run of the app's own names as one piece of text. The classes with no call are `unread`.
     *
     * @param {string[]} tokens - The class names of the list, in order.
     * @returns {{ parts: { call?: string, text?: string }[], unread: string[], calls: { call: string }[] } | null}
     *   The parts; or `null` where every token must be a class and one is not.
     */
    function partsOf(tokens) {
      const parts = []
      const unread = []
      for (const token of tokens) {
        // A class that draws nothing is left out of the list the fix writes: no call returns it,
        // and nothing renders without it.
        if (drawsNothing(token)) continue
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
      return { parts, unread, calls }
    }

    /**
     * A class list read into the calls that return its classes, and the fix that writes them
     * without changing what renders.
     *
     * The classes the map has a call for are named and, where the map is reachable when the string
     * is evaluated, written: every token is a class the workspace's build turns into CSS, and the
     * calls return those same classes. The app's own class names stay as text beside them. A class
     * the map has no call for stays as text too and is named on its own (`unread`): its string is
     * rewritten only where each part becomes an argument of its own, so what is left to report is
     * that class alone. Without the fix the calls are still named.
     *
     * A value the module builds as it loads has no class map yet. The property of an object literal
     * can take the calls as a getter, which runs when the value is first read; anything else at the
     * top of a module is named and left.
     *
     * @param {import('estree').Node} node - The string literal or template quasi.
     * @param {string[]} tokens - The class names of the list, in order.
     * @param {boolean} named - Whether only the name of what holds the string says it is class text.
     * @param {string} text - The string as written, with the whitespace at its edges.
     * @returns {{ shown: string, unread: string[], joined: boolean, loadTime: boolean, fix: ((fixer: import('eslint').Rule.RuleFixer) => import('eslint').Rule.Fix[]) | null } | null}
     *   The calls as a component writes them, the classes with no call, whether the string is joined
     *   to a value beside it, whether the value is built as the module loads, and the fix; or `null`
     *   when no class has a call.
     */
    function rewriteOf(node, tokens, named, text) {
      if (isTest || typeof classCallSource !== 'function') return null
      const read = partsOf(tokens)
      if (!read?.calls.length) return null
      const { parts, unread, calls } = read
      const target = literalTargetOf(node)
      // A template with holes that is not written as one list is left to its parts, which are
      // named where they stand.
      let access = target
        ? accessAt(target.node)
        : node.type === 'TemplateElement'
          ? accessAt(node)
          : null
      // No call can stand in a value the module builds as it loads. A property of an object literal
      // can hold one as a getter, which runs when the value is first read, after the app has bonded
      // its map.
      const lazy = target && access === null ? getterFor(target) : null
      if (lazy) access = lazy.access
      // A constant the module declares for its own use can return the calls from a function, which
      // runs where the value was used; so can each element of a list of such strings.
      const deferred = target && access === null ? deferredFor(target) : null
      if (deferred) access = deferred.access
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
      // The message names the calls as the fix writes them where the string stands. A class left as
      // text is named on its own; for the rest, the calls alone are named.
      const reach = access?.text ?? 'cm.'
      const list = replacementFor(target, reach, parts, joined, merges)
      const inPlace = replacementFor(target, reach, parts, null, merges)
      const shown = unread.length
        ? calls.map((part) => `${reach}${part.call}`).join(', ')
        : lazy
          ? `get ${lazy.name}() { return ${inPlace} }`
          : deferred
            ? deferred.list
              ? `() => ${inPlace}`
              : `const ${deferred.name} = () => ${inPlace}`
            : list
      // A bare word (`'transition'`, `'hidden'`) is spelled the same as values of other kinds. Where
      // only a name says the string is a class list, writing the call could change what the value
      // is for: it is named, and left.
      const bare = tokens.length === 1 && !STRUCTURED.test(tokens[0])
      const written =
        !!target &&
        !!access &&
        !access.outOfScope &&
        !(named && bare) &&
        parts.every((part) => part.call || quoted(part.text)) &&
        (unread.length ? separate || joined || lazy || !!deferred : true)
      return {
        shown,
        unread,
        joined: !!joined,
        deferred,
        // The value is built as the module loads, before the app has a class map.
        loadTime: access === null && (target !== null || node.type === 'TemplateElement'),
        fix: !written
          ? null
          : (fixer) => {
              const expression = replacementFor(target, access.text, parts, joined, merges)
              const edits = [
                lazy
                  ? fixer.replaceText(lazy.property, `get ${lazy.name}() { return ${expression} }`)
                  : deferred
                    ? fixer.replaceText(target.node, `() => ${expression}`)
                    : // A JSX attribute's string becomes an expression, which stands in braces.
                      fixer.replaceText(target.node, target.jsx ? `{${expression}}` : expression),
              ]
              // Where the value was read, the function is called.
              if (deferred) edits.push(...deferred.edits(fixer))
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
     * The property of an object literal whose value a string is, for that value to become a getter.
     * A getter runs when the value is first read, after the app has bonded its map, where the
     * property's value would be built as the module loads. A computed key, a shorthand, a method
     * or a getter already has no value to move; and the literal's values must not be read before
     * the app has a map (`readLaterThanBoot`).
     *
     * @param {{ node: import('estree').Node, jsx: boolean }} target - The string literal, or a
     *   template with no hole.
     * @returns {{ property: import('estree').Node, name: string, access: { text: string, addImport: boolean } } | null}
     *   The property, its key as written, and how the class map is reached from where it stands.
     */
    function getterFor(target) {
      const property = target.node.parent
      if (
        property.type !== 'Property' ||
        property.parent.type !== 'ObjectExpression' ||
        property.value !== target.node ||
        property.computed ||
        property.method ||
        property.shorthand ||
        // Only a literal a getter could be read later through: see `readLaterThanBoot`.
        !readLaterThanBoot(property.parent)
      )
        return null
      const key = property.key
      if (key.type === 'TemplateLiteral' && key.expressions.length) return null
      if (!['Identifier', 'Literal', 'TemplateLiteral'].includes(key.type)) return null
      let scope
      try {
        scope = sourceCode.getScope(target.node)
      } catch (_error) {
        return null
      }
      return {
        property,
        name: sourceCode.getText(key),
        access: { text: 'getClassMap().', addImport: !bindingOf(scope, 'getClassMap') },
      }
    }

    /** An account a scope gives of a reference: a function under the plain-JavaScript parser, a value under the TypeScript one. */
    const account = (reference, key) =>
      typeof reference[key] === 'function' ? reference[key]() : reference[key]

    /** Where a read of a value cannot become a call without changing what it does (`typeof X`, `...X`). */
    const NOT_A_CALL = new Set([
      'UnaryExpression',
      'UpdateExpression',
      'SpreadElement',
      'TaggedTemplateExpression',
      'TSTypeQuery',
      'ExportDefaultDeclaration',
      'ExportSpecifier',
    ])

    /** A file that is a template with a script in it, whose template reads what the script declares. */
    const TEMPLATE_FILE = /\.(vue|svelte|astro)$/

    /**
     * The constant at the top of a module that a string is, or the list of strings it is an element
     * of, for its value to become a function: the calls are returned when the function is called,
     * where the value was used, after the app has bonded its map.
     *
     * Only where nothing depends on the value being a string as the module loads: the constant is
     * declared for the module alone (not exported, with no type written for it, in a file that is
     * one script and not a template), and every read of it in the module is inside a function. A
     * list is read an element at a time (`HEIGHTS[i]`), so every element becomes a function, and
     * each must be a class list the map has a call for every class of.
     *
     * @param {{ node: import('estree').Node, jsx: boolean }} target - The string literal, or a
     *   template with no hole.
     * @returns {{ name: string, list: boolean, access: { text: string, addImport: boolean }, edits: (fixer: import('eslint').Rule.RuleFixer) => import('eslint').Rule.Fix[] } | null}
     *   The constant's name, whether it is a list, how the class map is reached, and the edits that
     *   call the function where the value was read; or `null`.
     */
    function deferredFor(target) {
      const node = target.node
      // What a template reads of the script beside it (`:class="tone"` in a `.vue` or `.svelte`
      // file) is outside the script's scopes, so its reads cannot be written.
      if (TEMPLATE_FILE.test(context.filename ?? context.physicalFilename ?? '')) return null
      const list = node.parent.type === 'ArrayExpression' ? node.parent : null
      // What holds the value, through what only wraps it (`[…] as const`, a list the module keeps).
      let whole = list ?? node
      while (WRAPPERS.has(whole.parent.type) && whole.parent.expression === whole)
        whole = whole.parent
      const holder = whole.parent
      if (holder.type !== 'VariableDeclarator' || holder.init !== whole) return null
      // A constant at the top of the module that no other module reads.
      const declaration = holder.parent
      if (
        declaration.type !== 'VariableDeclaration' ||
        declaration.kind !== 'const' ||
        declaration.parent.type !== 'Program'
      )
        return null
      if (holder.id.type !== 'Identifier' || holder.id.typeAnnotation) return null
      const name = holder.id.name
      // An element made a function by an earlier pass already is one.
      const isThunk = (element) => element?.type === 'ArrowFunctionExpression'
      if (
        list &&
        !list.elements.every(
          (element) =>
            isThunk(element) ||
            (element?.type === 'Literal' &&
              typeof element.value === 'string' &&
              element.value
                .trim()
                .split(/\s+/)
                .every((token) => classCallSource(token))),
        )
      )
        return null
      let scope
      try {
        scope = sourceCode.getScope(holder)
      } catch (_error) {
        return null
      }
      const variable = scope.set.get(name)
      if (!variable) return null
      const edits = []
      for (const reference of variable.references) {
        const identifier = reference.identifier
        if (identifier === holder.id || account(reference, 'isWrite')) continue
        // A type that names the constant (`typeof HEIGHTS`) would change with its value.
        if (account(reference, 'isTypeReference')) return null
        const read = identifier.parent
        if (!enclosingFunction(identifier)) return null
        if (list) {
          if (read.type !== 'MemberExpression' || read.object !== identifier || read.optional)
            return null
          // The length of a list is the length of the list of functions it becomes.
          if (!read.computed) {
            if (read.property.type === 'Identifier' && read.property.name === 'length') continue
            return null
          }
          // A read a pass before already calls.
          if (read.parent?.type === 'CallExpression' && read.parent.callee === read) continue
          edits.push((fixer) => fixer.insertTextAfterRange(read.range, '()'))
          continue
        }
        // A shorthand property names the constant and its value: `{ tone }` becomes `{ tone: tone() }`.
        if (read.type === 'Property' && read.value === identifier && read.shorthand) {
          edits.push((fixer) => fixer.replaceText(identifier, `${name}: ${name}()`))
          continue
        }
        const callee =
          read.callee === identifier && ['CallExpression', 'NewExpression'].includes(read.type)
        const member = read.type === 'MemberExpression' && read.object === identifier
        const assigned =
          (read.type === 'AssignmentExpression' && read.left === identifier) ||
          (read.type === 'AssignmentPattern' && read.left === identifier)
        if (NOT_A_CALL.has(read.type) || callee || member || assigned) return null
        edits.push((fixer) => fixer.replaceText(identifier, `${name}()`))
      }
      return {
        name,
        list: list !== null,
        access: { text: 'getClassMap().', addImport: !bindingOf(scope, 'getClassMap') },
        // The reads are written once: by the report of a list's first element, whichever pass
        // rewrites it (an element made a function by an earlier pass is one already).
        edits: (fixer) =>
          list &&
          list.elements.slice(0, list.elements.indexOf(node)).some((element) => !isThunk(element))
            ? []
            : edits.map((edit) => edit(fixer)),
      }
    }

    /**
     * Whether the values of an object literal are first read after the app has bonded its map, so
     * that a property of it can be a getter. The literal, or the list or object it is nested in, is
     * what a declaration at the top of the module holds, or what a class field holds; and nothing at
     * the top of the module reads what the declaration holds. A literal a call takes
     * (`cva({ base: 'flex' })`, `Object.freeze({…})`), or one a module reads as it loads, may be
     * read before the app has a map, when the class map cannot be reached yet.
     *
     * @param {import('estree').Node} object - The object literal the property is directly in.
     * @returns {boolean} Whether a getter there first runs after the app has bonded its map.
     */
    function readLaterThanBoot(object) {
      // The outermost list or object the literal is nested in: through the property that holds an
      // inner one, through a list, and through what a declaration wraps its value in (`[…] as
      // const`, `{…} satisfies Tones`).
      let whole = object
      for (let p = whole.parent; p; p = whole.parent) {
        if (p.type === 'Property' && p.value === whole) whole = p.parent
        else if (p.type === 'ArrayExpression') whole = p
        else if (WRAPPERS.has(p.type) && p.expression === whole) whole = p
        else break
      }
      const holder = whole.parent
      if (holder.type !== 'VariableDeclarator')
        return FIELD_TYPES.has(holder.type) && holder.value === whole
      if (holder.init !== whole || holder.id.type !== 'Identifier') return false
      // A declaration at the top of the module, which an export may wrap.
      let statement = holder.parent?.parent
      if (statement?.type === 'ExportNamedDeclaration') statement = statement.parent
      if (statement?.type !== 'Program') return false
      let variable
      try {
        variable = sourceCode.getScope(holder).set.get(holder.id.name)
      } catch (_error) {
        return false
      }
      // A read of what the declaration holds at the top of the module runs as the module loads. One
      // inside a function runs when the function is called, after the app has started. The
      // declaration itself is no read, nor is a type's mention, nor handing the map out as default.
      return (
        !!variable &&
        variable.references.every(
          (reference) =>
            account(reference, 'isWrite') ||
            account(reference, 'isValueReference') === false ||
            reference.identifier.parent.type === 'ExportDefaultDeclaration' ||
            !!enclosingFunction(reference.identifier),
        )
      )
    }

    /**
     * The node an expression may replace, where the string stands: the literal itself, or a
     * template with no hole as a whole. A template with holes is read as one list of its own.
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
      // A tagged template keeps its template.
      if (parent.type === 'TaggedTemplateExpression') return null
      // A literal under an assertion of `const` is replaced as that assertion: a call cannot stand
      // under one, which only a literal may carry.
      if (
        (parent.type === 'TSAsExpression' && /\bas\s+const\s*$/.test(sourceCode.getText(parent))) ||
        (parent.type === 'TSTypeAssertion' && sourceCode.getText(parent.typeAnnotation) === 'const')
      )
        return { node: parent, jsx: false }
      return { node: target, jsx: parent.type === 'JSXAttribute' && parent.value === target }
    }

    /**
     * The whitespace that joins a string to a value beside it, where the string is text in a list
     * built by joining values: an operand of `+` (`cm.textSize('sm') + ' text-primary'`,
     * `'p-4 ' + tone`), what an appending assignment adds (`el.className += ' p-4'`), a hole of a
     * template or an element of a list with text or a value beside it (`` `p-4${on ? ' mt-2' : ''}` ``),
     * and the same through a call that joins a list's values with whitespace. The whitespace at
     * such an edge is what separates the last class before it from the first after it: a call
     * written in the string's place has none, so it stays as text of its own.
     *
     * @param {import('estree').Node} node - The string literal, or a template with no hole.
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
        } else if (
          (p.type === 'TemplateLiteral' && p.expressions.includes(n)) ||
          (p.type === 'ArrayExpression' && p.elements.includes(n))
        ) {
          // A hole of a template, or an element of a list, is joined to what stands beside it
          // there: an edge with something beside it keeps its whitespace. An edge with nothing
          // beside it is still open to what joins the whole template or list.
          if (p.type === 'TemplateLiteral') {
            const at = p.expressions.indexOf(n)
            if (leftOpen && p.quasis[at].value.cooked !== '') {
              leading = /^\s+/.exec(text)?.[0] ?? ''
              leftOpen = false
            }
            if (rightOpen && p.quasis[at + 1].value.cooked !== '') {
              trailing = /\s+$/.exec(text)?.[0] ?? ''
              rightOpen = false
            }
          } else {
            const at = p.elements.indexOf(n)
            if (leftOpen && at > 0) {
              leading = /^\s+/.exec(text)?.[0] ?? ''
              leftOpen = false
            }
            if (rightOpen && at < p.elements.length - 1) {
              trailing = /\s+$/.exec(text)?.[0] ?? ''
              rightOpen = false
            }
          }
        } else if (
          (p.type === 'MemberExpression' && methodCallee(p) && p.object === n) ||
          givesBackListValues(p, n)
        ) {
          // A list is read through the method called on it, and the call that gives its values back
          // leaves its edges as they were (`[…].filter(Boolean).join(' ')`): what the result is
          // joined to, the first element's start and the last one's end are.
        } else if (!VALUE_WRAPPERS.has(p.type)) break
      }
      return leading || trailing ? { leading, trailing } : null
    }

    /**
     * Whether a call gives back the values of the list it is made on, as they stand: joined with
     * whitespace, or some of them (`filter`, `flat`). A call that computes with them does not.
     *
     * @param {import('estree').Node} call - The call.
     * @param {import('estree').Node} made - The member access the call is made on.
     * @returns {boolean} Whether the call is one of these.
     */
    const givesBackListValues = (call, made) =>
      call.type === 'CallExpression' &&
      call.callee === made &&
      methodCallee(made) &&
      (made.property.name === 'filter' ||
        made.property.name === 'flat' ||
        (made.property.name === 'join' &&
          call.arguments.length > 0 &&
          call.arguments.every(
            (argument) => typeof argument.value === 'string' && /^\s*$/.test(argument.value),
          )))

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
     * function that returns it, a list method that gives the list's values back (`givesBackValues`),
     * and the composer call that takes it. A step that computes with the string instead ends the
     * chain: another call's argument (`SIZE[size ?? 'md']`, `getAttribute('class')`), a compared
     * option, an index.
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
        } else if (methodCallee(p) && nodes.has(p.object)) {
          // The call it names is judged next; the list it is made on is the chain so far.
          nodes.add(p)
        } else if (givesBackValues(p, nodes)) {
          nodes.add(p)
        } else if (p.type === 'CallExpression') {
          if (!takesClasses(p) || !p.arguments.some((argument) => nodes.has(argument))) break
          nodes.add(p)
          composer = calleeInfo(p).name
        } else break
      }
      return { nodes, composer }
    }

    /** The member access a call is made on (`[…].join`), by its plain name. */
    const methodCallee = (node) =>
      node.type === 'MemberExpression' &&
      !node.computed &&
      node.property.type === 'Identifier' &&
      node.parent?.type === 'CallExpression' &&
      node.parent.callee === node

    /**
     * Whether a call gives back the values of the list it is made on as they stand, so that a string
     * in the list is still what the value holds: `[…].join(' ')`, which joins them with whitespace;
     * `[…].filter(Boolean)` and `[…].flat()`, which leave some out or open inner lists; and a
     * mapping call, which holds what its callback returns as it stands.
     *
     * @param {import('estree').Node} call - The call.
     * @param {Set<unknown>} nodes - The chain so far.
     * @returns {boolean} Whether the call is one of these.
     */
    const givesBackValues = (call, nodes) => {
      if (call.type !== 'CallExpression' || !methodCallee(call.callee)) return false
      const name = call.callee.property.name
      if (name === 'map' || name === 'flatMap')
        return call.arguments.some((argument) => nodes.has(argument))
      // The list the method is made on: a list literal, or what such a call gave back.
      if (!nodes.has(call.callee.object)) return false
      if (name === 'join')
        return call.arguments.every(
          (argument) => typeof argument.value === 'string' && /^\s*$/.test(argument.value),
        )
      return name === 'filter' || name === 'flat'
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
      // A template with holes is judged by the text it holds, as one string.
      const text =
        typeof node.value === 'string'
          ? node.value
          : node.type === 'TemplateLiteral'
            ? node.quasis.map((quasi) => quasi.value.cooked ?? '').join(' ')
            : (node.value?.cooked ?? '')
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
                looksLikeClassList(text) &&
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
                return looksLikeClassList(text) &&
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
                looksLikeClassList(text) &&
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
              looksLikeClassList(text) &&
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
          case 'TSInterfaceDeclaration':
          case 'TSPropertySignature':
          case 'TSMethodSignature':
          case 'TSTypeLiteral':
          case 'TSTypeAliasDeclaration':
          case 'TSTypeParameterDeclaration':
          case 'TSTypeReference':
          case 'TSClassImplements':
          case 'TSInterfaceHeritage':
            // The name of an interface's member is a type's, as its value is: `'text-primary': true`.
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

    /**
     * Whether a hole's value begins, or ends, with whitespace or with nothing, as the way it is
     * written says: a string, a sum, a choice or a conjunction of such. A value of another kind
     * (`tone`, a call) may begin with anything.
     *
     * @param {import('estree').Node} expression - The hole's expression.
     * @param {'left' | 'right'} side - The edge in question.
     * @returns {boolean} Whether no class of the text beside the hole can be glued to that edge.
     */
    function edgeIsApart(expression, side) {
      const first = side === 'left'
      switch (expression.type) {
        case 'Literal':
          return (
            typeof expression.value === 'string' &&
            (expression.value === '' || (first ? /^\s/ : /\s$/).test(expression.value))
          )
        case 'BinaryExpression':
          return (
            expression.operator === '+' &&
            edgeIsApart(first ? expression.left : expression.right, side)
          )
        case 'ConditionalExpression':
          return edgeIsApart(expression.consequent, side) && edgeIsApart(expression.alternate, side)
        case 'LogicalExpression':
          return edgeIsApart(expression.left, side) && edgeIsApart(expression.right, side)
        case 'ChainExpression':
        case 'TSAsExpression':
        case 'TSTypeAssertion':
        case 'TSNonNullExpression':
        case 'TSSatisfiesExpression':
          return edgeIsApart(expression.expression, side)
        default:
          return false
      }
    }

    /**
     * Whether an expression is class text all of which the fix has written: calls on the class map,
     * whitespace and nothing, joined by sums, choices and conjunctions. Such a hole's value is
     * known to the last character, so text glued to it can be joined to it by a sum, as the
     * template joined them, and render the same.
     *
     * @param {import('estree').Node} expression - The hole's expression.
     * @returns {boolean} Whether nothing in it is a string of classes or a value of another kind.
     */
    function isWrittenClassText(expression) {
      switch (expression.type) {
        case 'Literal':
          return typeof expression.value === 'string' && /^\s*$/.test(expression.value)
        case 'CallExpression':
        case 'MemberExpression':
          // A call on the class map, or a member read from it, through what the map returns:
          // `cm.flex()`, `cm.card`, `getClassMap().when({ on: 'hover' }).bgColor('error')`.
          return onClassMap(expression)
        case 'BinaryExpression':
          return (
            expression.operator === '+' &&
            isWrittenClassText(expression.left) &&
            isWrittenClassText(expression.right)
          )
        case 'ConditionalExpression':
          return (
            isWrittenClassText(expression.consequent) && isWrittenClassText(expression.alternate)
          )
        case 'LogicalExpression':
          return isWrittenClassText(expression.left) && isWrittenClassText(expression.right)
        case 'ChainExpression':
        case 'TSAsExpression':
        case 'TSTypeAssertion':
        case 'TSNonNullExpression':
        case 'TSSatisfiesExpression':
          return isWrittenClassText(expression.expression)
        default:
          return false
      }
    }

    /**
     * Whether a call or a member read is made on the class map, through what the map returns.
     *
     * @param {import('estree').Node} expression - The call (`cm.flex()`,
     *   `getClassMap().when({ on: 'hover' }).bgColor('error')`) or the member read (`cm.card`).
     * @returns {boolean} Whether what it is made on is `getClassMap()` or a name bound to the map.
     */
    function onClassMap(expression) {
      let at = expression
      for (;;) {
        if (at.type === 'MemberExpression' && !at.computed && !at.optional) {
          at = at.object
          continue
        }
        if (
          at.type === 'CallExpression' &&
          !(at.callee.type === 'Identifier' && at.callee.name === 'getClassMap')
        ) {
          at = at.callee
          continue
        }
        break
      }
      if (at.type === 'CallExpression') return at.callee.name === 'getClassMap'
      if (at.type !== 'Identifier' || at.name !== 'cm') return false
      try {
        const bound = bindingOf(sourceCode.getScope(expression), 'cm')
        return !!bound && boundToClassMap(bound)
      } catch (_error) {
        return false
      }
    }

    /**
     * Whether an expression still holds a string of classes the fix would write: the template
     * waits for those, and is rewritten as one list once nothing in it is left to fix.
     *
     * @param {import('estree').Node} expression - The hole's expression.
     * @returns {boolean} Whether a string inside it is class text every class of which has a call.
     */
    function holdsClassString(expression) {
      let found = false
      // The walk needs no scope: only the nodes under the expression are looked at.
      const visit = (node) => {
        if (found || !node || typeof node.type !== 'string') return
        if (node.type === 'Literal' && typeof node.value === 'string') {
          const tokens = node.value.trim().split(/\s+/).filter(Boolean)
          if (
            tokens.length &&
            tokens.every((token) => drawsNothing(token) || classCallSource(token))
          ) {
            found = true
            return
          }
        }
        for (const key of Object.keys(node)) {
          if (['parent', 'loc', 'range', 'tokens', 'comments'].includes(key)) continue
          const value = node[key]
          if (Array.isArray(value)) value.forEach((child) => visit(child))
          else if (value && typeof value.type === 'string') visit(value)
        }
      }
      visit(expression)
      return found
    }

    /**
     * A template with holes, as one class list where it is class text: each run of class names
     * becomes the calls that return them, each hole the value it stands for, and each run of
     * whitespace between them text of its own. The template only joined its parts; the list is
     * joined the same way (`[…].join(' ')`), so the composer merges nothing here.
     *
     * Only a template whose holes stand apart from the text around them is a list: one glued into
     * a word builds a class name, which the visitor reports on its own. A hole stands apart where
     * whitespace parts it from the text, or where its own value begins, or ends, with whitespace
     * or with nothing (`p-4${on ? ' mt-2' : ''}`): the text is then joined to the hole as the
     * template joined them, by a sum. A part that is no class list, or has a report of its own
     * (markup, a colour not yet declared), keeps every part to itself.
     *
     * @param {import('estree').Node} node - The template with holes.
     * @param {object | null} verdict - Where the template was found to be class text.
     * @returns {boolean} Whether the template was reported as one list.
     */
    function rewriteTemplate(node, verdict) {
      if (!verdict || verdict.token || verdict.markup || verdict.selector) return false
      if (isTest || typeof classCallSource !== 'function') return false
      const quasis = node.quasis
      const last = quasis.length - 1
      const written = (quasi) => quasi.value.cooked ?? quasi.value.raw
      // An expression with text glued to it, before or after, makes one word with that text; so do
      // two expressions with nothing between them. A hole may stand glued where its own value
      // begins, or ends, with whitespace or with nothing, or is class text the fix has written:
      // the text is then joined to it by a sum, exactly as the template joined them.
      const stands = (expression, side) =>
        edgeIsApart(expression, side) || isWrittenClassText(expression)
      for (const [index, quasi] of quasis.entries()) {
        const text = written(quasi)
        if (!text) {
          if (index > 0 && index < last) return false
          continue
        }
        if (index > 0 && !/^\s/.test(text) && !stands(node.expressions[index - 1], 'right')) {
          return false
        }
        if (index < last && !/\s$/.test(text) && !stands(node.expressions[index], 'left'))
          return false
      }
      // A string of classes inside a hole is written where it stands first. Until then the text is
      // reported part by part, as the text of a template that is no list is, and nothing is written.
      if (node.expressions.some(holdsClassString)) {
        for (const quasi of quasis) {
          const text = written(quasi)
          if (text.trim()) check(quasi, text, classify(quasi))
        }
        return true
      }
      const parts = []
      const unread = []
      const offenders = []
      let kind = ''
      for (const [index, quasi] of quasis.entries()) {
        // The whitespace at each edge of a quasi joins its hole to the text beside it.
        const lead = /^\s+/.exec(written(quasi))?.[0] ?? ''
        const rest = written(quasi).slice(lead.length)
        const trail = index < last ? (/\s+$/.exec(rest)?.[0] ?? '') : ''
        const classes = rest.slice(0, rest.length - trail.length)
        if (lead) parts.push({ space: lead })
        if (classes) {
          const list = judge(quasi, classes, verdict)
          // A part with no class to report, or with a report of its own, keeps every part to itself.
          if (!list || list === 'reported') return false
          const read = partsOf(list.tokens)
          if (!read) return false
          parts.push(...read.parts)
          unread.push(...read.unread)
          offenders.push(...list.offenders)
          kind ||= list.kind
        }
        if (trail) parts.push({ space: trail })
        if (index < last) {
          // A hole with no whitespace between it and the classes beside it is joined to them by a
          // sum, as the template joined them.
          const next = written(quasis[index + 1])
          parts.push({
            source: node.expressions[index],
            gluedLeft: !!classes && !trail,
            gluedRight: next !== '' && !/^\s/.test(next),
          })
        }
      }
      // A list is rewritten for a class that has a call; a name the text cannot hold in quotes stays.
      if (!parts.some((part) => part.call)) return false
      if (!parts.every((part) => part.call || part.source || part.space || quoted(part.text)))
        return false
      // Where a single space stands between two parts and nowhere else, the list is joined with it.
      // Any other whitespace, and one at an edge, stays as text of its own and nothing joins the list.
      const single = parts.every(
        (part, index) =>
          !part.space || (part.space === ' ' && index > 0 && index < parts.length - 1),
      )
      const reached = accessAt(node)
      // The property of an object literal at the top of a module takes the list as a getter.
      const lazy = reached === null ? getterFor({ node }) : null
      const access = lazy ? lazy.access : reached
      // Joined as the template joined its parts.
      const joinedList = (reach) => {
        const items = []
        // Whether the part before was a hole glued to what comes after it.
        let glued = false
        for (const part of parts) {
          if (single && part.space) continue
          if (part.source) {
            // A sum binds tighter than a choice or a conjunction: a hole that enters one on either
            // side is parenthesized, to stay one value of its own.
            const choice =
              (part.gluedLeft || part.gluedRight) &&
              /^(Conditional|Logical)Expression$/.test(part.source.type)
            const text = choice
              ? `(${sourceCode.getText(part.source)})`
              : sourceCode.getText(part.source)
            if (items.length && (part.gluedLeft || glued))
              items[items.length - 1] = `${items[items.length - 1]} + ${text}`
            else items.push(text)
            glued = part.gluedRight
            continue
          }
          const text = part.call
            ? reach + part.call
            : part.space
              ? whitespaceText(part.space)
              : quoted(part.text)
          if (items.length && glued)
            items[items.length - 1] = `${items[items.length - 1]} + ${text}`
          else items.push(text)
          glued = false
        }
        return items.length === 1
          ? items[0]
          : `[${items.join(', ')}].join(${single ? "' '" : "''"})`
      }
      const shown = lazy
        ? `get ${lazy.name}() { return ${joinedList(access.text)} }`
        : joinedList(access?.text ?? 'cm.')
      context.report({
        node,
        messageId: unread.length ? 'tailwindPartly' : access ? `${kind}Calls` : `${kind}Constant`,
        data: { text: unread.length ? unread.join(' ') : offenders.join(' '), calls: shown },
        fix:
          !access || access.outOfScope
            ? null
            : (fixer) => {
                const edits = [
                  lazy
                    ? fixer.replaceText(lazy.property, shown)
                    : fixer.replaceText(node, joinedList(access.text)),
                ]
                if (access.declaration)
                  edits.push(
                    fixer.insertTextBeforeRange(access.declaration.range, access.declaration.text),
                  )
                if (access.addImport) edits.push(importFix(fixer))
                return edits
              },
      })
      return true
    }

    const visitors = {
      Literal(node) {
        if (typeof node.value !== 'string') return
        check(node, node.value, classify(node))
        reportTemplateAttributes(node, node.value)
      },
      TemplateLiteral(node) {
        // A template with holes is one list: it is reported as a whole where every part of it can be.
        if (node.expressions.length && rewriteTemplate(node, classify(node))) return
        for (const quasi of node.quasis) {
          const text = quasi.value.cooked ?? quasi.value.raw
          if (text.trim() && !ownReport.has(quasi)) check(quasi, text, classify(quasi))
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
          // In tailwind-only mode (`!everyClass`), a custom stylesheet prefix such as `language-${lang}`
          // or `mol-sheet-${side}` is not a Tailwind utility or variant and belongs to the app's CSS.
          if (!everyClass && tail && !oracle.isUtilityPrefix(tail) && !tail.startsWith('['))
            continue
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
