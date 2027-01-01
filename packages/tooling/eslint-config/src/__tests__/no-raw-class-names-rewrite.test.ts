import { Linter, RuleTester } from 'eslint'
import tseslint from 'typescript-eslint'
import { describe, expect, it } from 'vitest'

import { noRawClassNames } from '../rules/no-raw-class-names.mjs'

/**
 * `molecule-local/no-raw-class-names` with the installed class map's reading of a class into the
 * call that returns it: the message names the calls to write, and the fix writes them wherever
 * that can be done without changing what renders, and nowhere else.
 *
 * The reading here is a fixed table, so each case states which class has a call. That the real
 * class map reads every class it emits is the bond's own test; that the shared config hands the
 * rule that reading is `config.test.ts`.
 *
 * @module
 */

RuleTester.describe = describe
RuleTester.it = it

/** The classes the stand-in class map reads, by the call that returns each. */
const CALLS: Record<string, string> = {
  flex: 'cm.flex()',
  'gap-4': 'cm.gap(4)',
  'p-4': "cm.sp('p', 4)",
  'bg-error': "cm.bgColor('error')",
  'hover:bg-error': "cm.when({ on: 'hover' }).bgColor('error')",
  // A colour whose name is a class of its own (`border-secondary`, `underline`): a value in quotes.
  'bg-rounded-xl': "cm.bgColor('rounded-xl')",
  'hover:bg-rounded-xl': "cm.when({ on: 'hover' }).bgColor('rounded-xl')",
}
/** The classes the stand-in build turns into CSS. */
const CLASSES = [...Object.keys(CALLS), 'rounded-xl']
const settings = {
  'molecule-local': {
    tailwind: {
      isClass: (token: string) => CLASSES.includes(token),
      isUtilityPrefix: (fragment: string) => CLASSES.some((name) => name.startsWith(fragment)),
    },
    classCallSource: (token: string) => CALLS[token] ?? null,
  },
}
const tailwindMode = [{ classes: 'tailwind' }]
const TEST_FILE = 'src/__tests__/Badge.test.tsx'
/** A component with `cm` bound, as apps write one. */
const component = (body: string) => `function Badge() {\n  const cm = getClassMap()\n  ${body}\n}`
/** A report that names the calls. */
const calls = (text: string, named: string) => ({
  messageId: 'tailwindCalls',
  data: { text, calls: named },
})
/** A report with no call to name. */
const noCall = (text: string) => ({ messageId: 'tailwind', data: { text } })
/** A report of a class with no call, naming the calls beside it. */
const partly = (text: string, calls: string) => ({
  messageId: 'tailwindPartly',
  data: { text, calls },
})
/** A report of a class in a value the module builds as it loads: the calls are named for the function the value belongs in. */
const constant = (text: string, named: string) => ({
  messageId: 'tailwindConstant',
  data: { text, calls: named },
})
/** A report of a class in a constant the module declares for its own use, which the fix makes a function. */
const deferred = (text: string, named: string) => ({
  messageId: 'tailwindDeferred',
  data: { text, calls: named },
})
/**
 * The reading of a workspace whose composer merges, for the lists given: its merger drops the
 * earlier class of each, as `tailwind-merge` drops `pt-6` before `p-4`.
 */
const merging = (lists: string[][]): Record<string, unknown> => ({
  'molecule-local': {
    ...settings['molecule-local'],
    composerKeeps: (tokens: string[]) => !lists.some((list) => list.join(' ') === tokens.join(' ')),
  },
})

/**
 * The reading of a workspace whose app adds colours to its theme: its Tailwind build turns
 * `bg-<colour>` and `text-<colour>` into CSS, and the ones not yet declared are named undeclared.
 */
const appColours = (declared: string[], undeclared: string[]): Record<string, unknown> => {
  const appClasses = [...declared, ...undeclared].flatMap((colour) => [
    `bg-${colour}`,
    `text-${colour}`,
  ])
  return {
    'molecule-local': {
      ...settings['molecule-local'],
      tailwind: {
        isClass: (token: string) => [...CLASSES, ...appClasses].includes(token),
        isUtilityPrefix: (fragment: string) =>
          [...CLASSES, ...appClasses].some((name) => name.startsWith(fragment)),
      },
      undeclaredColours: (tokens: string[]) => {
        const missing = undeclared.filter((colour) =>
          tokens.some((token) => [`bg-${colour}`, `text-${colour}`].includes(token)),
        )
        return missing.length ? missing : null
      },
    },
  }
}

/**
 * The reading of a workspace whose build still turns a switch of Tailwind 3 into CSS (`transform`),
 * which draws nothing on its own: the fix leaves it out of the calls it writes.
 */
const withSwitch = (): Record<string, unknown> => ({
  'molecule-local': {
    ...settings['molecule-local'],
    tailwind: {
      isClass: (token: string) => [...CLASSES, 'transform'].includes(token),
      isUtilityPrefix: (fragment: string) =>
        [...CLASSES, 'transform'].some((name) => name.startsWith(fragment)),
    },
    drawsNothing: (token: string) => token === 'transform',
  },
})

/** The classes `cm.hideScrollbar` returns, and the one written beside them that no browser in use honours. */
const SCROLLBAR = '[scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
const SCROLLBAR_CLASSES = ['[scrollbar-width:none]', '[&::-webkit-scrollbar]:hidden']
const LEGACY_SCROLLBAR = '[-ms-overflow-style:none]'

/**
 * The reading of a workspace whose class map returns several classes for one member
 * (`cm.hideScrollbar`): where they all stand in one class list, the list is read as that member.
 */
const withPhrases = (): Record<string, unknown> => {
  const all = [...CLASSES, ...SCROLLBAR_CLASSES, LEGACY_SCROLLBAR]
  return {
    'molecule-local': {
      ...settings['molecule-local'],
      tailwind: {
        isClass: (token: string) => all.includes(token),
        isUtilityPrefix: (fragment: string) => all.some((name) => name.startsWith(fragment)),
      },
      classCallSource: (token: string) =>
        token === SCROLLBAR ? 'cm.hideScrollbar' : (CALLS[token] ?? null),
      foldClassPhrases: (tokens: string[]) => {
        const found = SCROLLBAR_CLASSES.map((own) => tokens.indexOf(own))
        if (found.includes(-1)) return tokens
        const first = Math.min(...found)
        const legacy = tokens.indexOf(LEGACY_SCROLLBAR)
        return tokens.flatMap((token, at) =>
          at === first ? [SCROLLBAR] : found.includes(at) || at === legacy ? [] : [token],
        )
      },
    },
  }
}

/** The classes of an element entering from invisible, as a list writes them. */
const EDGE = 'animate-in fade-in-0'

/**
 * The reading of a workspace whose class map takes an edge for an element entering
 * (`cm.enter({ opacity: 0 })`): where the animation and a part of the edge stand next to each
 * other, the list is read as that call.
 */
const withEdges = (): Record<string, unknown> => {
  const all = [...CLASSES, 'animate-in', 'fade-in-0']
  return {
    'molecule-local': {
      ...settings['molecule-local'],
      tailwind: {
        isClass: (token: string) => all.includes(token),
        isUtilityPrefix: (fragment: string) => all.some((name) => name.startsWith(fragment)),
      },
      classCallSource: (token: string) =>
        token === EDGE ? 'cm.enter({ opacity: 0 })' : (CALLS[token] ?? null),
      foldClassPhrases: (tokens: string[]) => {
        const at = tokens.indexOf('animate-in')
        return tokens[at + 1] === 'fade-in-0'
          ? [...tokens.slice(0, at), EDGE, ...tokens.slice(at + 2)]
          : tokens
      },
    },
  }
}

/**
 * The reading of a workspace whose app loads font families by name, as its build turns `font-[…]`
 * into CSS; the families not yet declared are named undeclared.
 */
const appFonts = (declared: string[], undeclared: string[]): Record<string, unknown> => {
  // As a class writes a family's name: a space as the underscore a class takes in place of one.
  const written = (family: string): string => `font-['${family.replaceAll(' ', '_')}']`
  const familyClasses = [...declared, ...undeclared].map(written)
  return {
    'molecule-local': {
      ...settings['molecule-local'],
      tailwind: {
        isClass: (token: string) => [...CLASSES, ...familyClasses].includes(token),
        isUtilityPrefix: (fragment: string) =>
          [...CLASSES, ...familyClasses].some((name) => name.startsWith(fragment)),
      },
      undeclaredFonts: (tokens: string[]) => {
        const missing = undeclared.filter((family) => tokens.includes(written(family)))
        return missing.length ? missing : null
      },
    },
  }
}

/** The language the rule is tested under. */
const languageOptions = {
  ecmaVersion: 2022,
  sourceType: 'module',
  parserOptions: { ecmaFeatures: { jsx: true } },
}

const ruleTester = new RuleTester({ languageOptions, settings })

ruleTester.run('no-raw-class-names (the calls, and the fix)', noRawClassNames, {
  valid: [
    {
      name: 'a bare word a name does not vouch for is never read as class text, so nothing is written: `flex` may be a CSS keyword',
      code: component("const look = 'flex'\n  return <div className={look} />"),
      options: tailwindMode,
    },
    {
      name: 'an argument of a call under a condition is a value: a colour whose name is a class of its own stays in quotes',
      code: "const tone = {\n  get className() {\n    return getClassMap().cn(getClassMap().bgColor('rounded-xl'), getClassMap().when({ on: 'hover' }).bgColor('rounded-xl'), getClassMap().when({ on: 'hover' }).when({ dark: true }).bgColor('rounded-xl'))\n  },\n}",
      options: tailwindMode,
    },
    {
      name: 'a constant made a function, and the calls where it was read, report nothing more',
      code: "import { getClassMap } from '@molecule/app-ui'\nconst TONE = () => getClassMap().bgColor('error')\nconst HEIGHTS = [() => getClassMap().gap(4)]\nfunction badge(i) {\n  const { TONE: tone } = { TONE: TONE() }\n  return <div className={tone ?? HEIGHTS[i]()} />\n}",
      options: tailwindMode,
    },
    {
      name: 'a class that draws nothing, once the fix has left it out of the calls',
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  return <div className={cm.sp('p', 4)} />\n}",
      options: tailwindMode,
      settings: withSwitch(),
    },
  ],
  invalid: [
    {
      name: 'a switch of Tailwind 3 beside classes with calls is left out of the calls the fix writes',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge() {\n  const cm = getClassMap()\n  return <div className="transform p-4 gap-4" />\n}',
      options: tailwindMode,
      settings: withSwitch(),
      errors: [calls('transform p-4 gap-4', "cm.cn(cm.sp('p', 4), cm.gap(4))")],
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  return <div className={cm.cn(cm.sp('p', 4), cm.gap(4))} />\n}",
    },
    {
      name: 'a switch of Tailwind 3 on its own is emptied: nothing could stand in its place, and it drew nothing',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge() {\n  const cm = getClassMap()\n  return <div className="transform" />\n}',
      options: tailwindMode,
      settings: withSwitch(),
      errors: [{ messageId: 'drawsNothing', data: { text: 'transform', fragment: 'transform' } }],
      output:
        'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge() {\n  const cm = getClassMap()\n  return <div className="" />\n}',
    },
    {
      name: 'a switch of Tailwind 3 alone in an argument of the composer empties that argument, and the rest stands',
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  return <div className={cm.cn('transform', cm.flex())} />\n}",
      options: tailwindMode,
      settings: withSwitch(),
      errors: [{ messageId: 'drawsNothing', data: { text: 'transform', fragment: 'transform' } }],
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  return <div className={cm.cn('', cm.flex())} />\n}",
    },
    {
      name: 'a switch of Tailwind 3 beside names that are not classes of the build is taken out of the string as it is written, and the names stay',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge() {\n  return <div className="glass-panel transform" />\n}',
      options: tailwindMode,
      settings: withSwitch(),
      errors: [{ messageId: 'drawsNothing', data: { text: 'transform', fragment: 'transform' } }],
      output:
        'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge() {\n  return <div className="glass-panel" />\n}',
    },
    {
      name: 'a switch of Tailwind 3 in the text of a template is taken out with the space that parted it from the hole, and reported once',
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge({ size }) {\n  return <div className={`transform ${size}`} />\n}",
      options: tailwindMode,
      settings: withSwitch(),
      errors: [{ messageId: 'drawsNothing', data: { text: 'transform', fragment: 'transform' } }],
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge({ size }) {\n  return <div className={`${size}`} />\n}",
    },
    {
      name: 'a switch of Tailwind 3 given to the DOM as a name is named and left: the DOM takes no name that is empty',
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge(el) {\n  el.classList.add('transform')\n}",
      options: tailwindMode,
      settings: withSwitch(),
      errors: [{ messageId: 'drawsNothing', data: { text: 'transform', fragment: 'transform' } }],
    },
    {
      name: 'the whitespace at the edge of the string stays for the value beside it, as the switch is taken out',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge({ tone }) {\n  return <div className={" transform" + tone} />\n}',
      options: tailwindMode,
      settings: withSwitch(),
      errors: [{ messageId: 'drawsNothing', data: { text: 'transform', fragment: 'transform' } }],
      output:
        'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge({ tone }) {\n  return <div className={" " + tone} />\n}',
    },
    {
      name: 'the classes a member returns as several of them are read, where they all stand in the list, as its one call; the class no browser in use honours goes with them',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Pane() {\n  const cm = getClassMap()\n  return <div className="flex [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden gap-4" />\n}',
      options: tailwindMode,
      settings: withPhrases(),
      errors: [
        calls(
          'flex [scrollbar-width:none] [&::-webkit-scrollbar]:hidden gap-4',
          'cm.cn(cm.flex(), cm.hideScrollbar, cm.gap(4))',
        ),
      ],
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Pane() {\n  const cm = getClassMap()\n  return <div className={cm.cn(cm.flex(), cm.hideScrollbar, cm.gap(4))} />\n}",
    },
    {
      name: 'half of those classes is no phrase: each is left as it is, and named on its own',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Pane() {\n  const cm = getClassMap()\n  return <div className="flex [scrollbar-width:none]" />\n}',
      options: tailwindMode,
      settings: withPhrases(),
      errors: [
        {
          messageId: 'tailwindPartly',
          data: { text: '[scrollbar-width:none]', calls: 'cm.flex()' },
        },
      ],
    },
    {
      name: 'an element entering, with the part of the edge it starts from beside its animation, is read as the one call that takes that edge',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Card() {\n  const cm = getClassMap()\n  return <div className="flex animate-in fade-in-0 gap-4" />\n}',
      options: tailwindMode,
      settings: withEdges(),
      errors: [
        calls(
          'flex animate-in fade-in-0 gap-4',
          'cm.cn(cm.flex(), cm.enter({ opacity: 0 }), cm.gap(4))',
        ),
      ],
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Card() {\n  const cm = getClassMap()\n  return <div className={cm.cn(cm.flex(), cm.enter({ opacity: 0 }), cm.gap(4))} />\n}",
    },
    {
      name: 'a font family the app has not declared is named with the declaration that makes the call compile, alongside supported utility calls, and nothing is written',
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  return <div className=\"font-['Inter'] p-4\" />\n}",
      options: tailwindMode,
      settings: appFonts(['Manrope'], ['Inter', 'Noto Sans JP']),
      errors: [
        {
          messageId: 'appFont',
          data: { text: "font-['Inter'] p-4", fonts: "'Inter'", declare: 'Inter: true' },
        },
        calls('p-4', "cm.sp('p', 4)"),
      ],
      output: null,
    },
    {
      // A space in a family's name is the underscore a class takes in place of one.
      name: 'a font family whose name is not an identifier is declared in quotes',
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  return <div className=\"font-['Noto_Sans_JP'] gap-4\" />\n}",
      options: tailwindMode,
      settings: appFonts(['Manrope'], ['Inter', 'Noto Sans JP']),
      errors: [
        {
          messageId: 'appFont',
          data: {
            text: "font-['Noto_Sans_JP'] gap-4",
            fonts: "'Noto Sans JP'",
            declare: "'Noto Sans JP': true",
          },
        },
        calls('gap-4', 'cm.gap(4)'),
      ],
      output: null,
    },
    {
      name: 'a colour whose name is a class of its own is written in quotes, under a condition too',
      code: "const tone = { className: 'bg-rounded-xl hover:bg-rounded-xl' }",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst tone = { get className() { return getClassMap().cn(getClassMap().bgColor('rounded-xl'), getClassMap().when({ on: 'hover' }).bgColor('rounded-xl')) } }",
      errors: [
        calls(
          'bg-rounded-xl hover:bg-rounded-xl',
          "get className() { return getClassMap().cn(getClassMap().bgColor('rounded-xl'), getClassMap().when({ on: 'hover' }).bgColor('rounded-xl')) }",
        ),
      ],
      options: tailwindMode,
    },
    {
      name: 'a class list inside a composer becomes its calls, as separate arguments',
      code: component("return <div className={cm.cn(cm.card, 'gap-4 p-4')} />"),
      output: component("return <div className={cm.cn(cm.card, cm.gap(4), cm.sp('p', 4))} />"),
      errors: [calls('gap-4 p-4', "cm.gap(4), cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: "a JSX attribute's string becomes the class map's composer over one call per class",
      code: component('return <div className="flex gap-4" />'),
      output: component('return <div className={cm.cn(cm.flex(), cm.gap(4))} />'),
      errors: [calls('flex gap-4', 'cm.cn(cm.flex(), cm.gap(4))')],
      options: tailwindMode,
    },
    {
      name: 'a single class becomes the one call',
      code: component('return <div className="flex" />'),
      output: component('return <div className={cm.flex()} />'),
      errors: [calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: 'a class under a condition keeps its condition',
      code: component('return <div className="hover:bg-error" />'),
      output: component("return <div className={cm.when({ on: 'hover' }).bgColor('error')} />"),
      errors: [calls('hover:bg-error', "cm.when({ on: 'hover' }).bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a template with no hole is read as a whole',
      code: component('return <div className={cn(`flex`)} />'),
      output: component('return <div className={cn(cm.flex())} />'),
      errors: [calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: "the app's own class name stays as text, next to the calls",
      code: component('return <div className="chart-tooltip flex" />'),
      output: component("return <div className={cm.cn('chart-tooltip', cm.flex())} />"),
      errors: [calls('flex', "cm.cn('chart-tooltip', cm.flex())")],
      options: tailwindMode,
    },
    {
      name: 'a branch of a condition is rewritten on its own',
      code: component("return <div className={active ? 'flex gap-4' : 'idle'} />"),
      output: component("return <div className={active ? cm.cn(cm.flex(), cm.gap(4)) : 'idle'} />"),
      errors: [calls('flex gap-4', 'cm.cn(cm.flex(), cm.gap(4))')],
      options: tailwindMode,
    },
    {
      name: 'a tone map whose name does not say it is class text is written too: every token is a class the build turns into CSS, and the calls return those classes',
      code: component(
        "const TONES = { error: 'bg-error' }\n  return <div className={TONES.error} />",
      ),
      output: component(
        "const TONES = { error: cm.bgColor('error') }\n  return <div className={TONES.error} />",
      ),
      errors: [calls('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a string held under a name that does not say it is class text is written: the calls return the same text, whatever it is used for',
      code: component("const look = 'p-4'\n  return <div className={look} />"),
      output: component("const look = cm.sp('p', 4)\n  return <div className={look} />"),
      errors: [calls('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: "a class-named binding's value is written: its name says what it is for",
      code: component("const chipClass = 'gap-4 p-4'\n  return <div className={chipClass} />"),
      output: component(
        "const chipClass = cm.cn(cm.gap(4), cm.sp('p', 4))\n  return <div className={chipClass} />",
      ),
      errors: [calls('gap-4 p-4', "cm.cn(cm.gap(4), cm.sp('p', 4))")],
      options: tailwindMode,
    },
    {
      name: 'a bare word is spelled the same as values of other kinds: where only a name says it is a class list, it is named and left',
      code: component(
        "function rowClass() {\n    return 'flex'\n  }\n  return <div className={rowClass()} />",
      ),
      errors: [calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: "a composer's argument is class text by where it sits, bare word or not, whatever name surrounds it",
      code: component("const iconClass = cn('flex')\n  return <div className={iconClass} />"),
      output: component('const iconClass = cn(cm.flex())\n  return <div className={iconClass} />'),
      errors: [calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: 'such a string with a class the map has no call for is named and not rewritten',
      code: component("const look = 'p-4 rounded-xl'\n  return <div className={look} />"),
      errors: [partly('rounded-xl', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'a selector names no call: none stands in a selector',
      code: component("return document.querySelector('.p-4')"),
      errors: [noCall('p-4')],
      options: tailwindMode,
    },
    {
      name: 'without `cm` bound, the fix declares it at the top of the function, as a component does',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge() {\n  return <div className="flex" />\n}',
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  return <div className={cm.flex()} />\n}",
      errors: [calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: 'every string of a function shares the one declaration: the fixes that would write it twice wait for the next pass',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge() {\n  return (\n    <div className="flex">\n      <span className="p-4" />\n    </div>\n  )\n}',
      output:
        'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge() {\n  const cm = getClassMap()\n  return (\n    <div className={cm.flex()}>\n      <span className="p-4" />\n    </div>\n  )\n}',
      errors: [calls('flex', 'cm.flex()'), calls('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'the declaration stands in the outermost function around the string, so a callback in it uses it',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge({ items }) {\n  return items.map((item) => (\n    <li key={item} className="flex">\n      {item}\n    </li>\n  ))\n}',
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge({ items }) {\n  const cm = getClassMap()\n  return items.map((item) => (\n    <li key={item} className={cm.flex()}>\n      {item}\n    </li>\n  ))\n}",
      errors: [calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: 'the declaration comes after the directives that must stay first',
      code: "import { getClassMap } from '@molecule/app-ui'\nexport function Badge() {\n  'use client'\n  return <div className=\"flex\" />\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nexport function Badge() {\n  'use client'\n  const cm = getClassMap()\n  return <div className={cm.flex()} />\n}",
      errors: [calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: "inside a hook's callback the declaration is the callback's own: the callback would otherwise depend on a name outside it",
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  useEffect(() => {\n    document.body.className = 'p-4'\n  }, [])\n  return null\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  useEffect(() => {\n    const cm = getClassMap()\n    document.body.className = cm.sp('p', 4)\n  }, [])\n  return null\n}",
      errors: [calls('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: "inside a hook's callback the callback declares its own `cm`, though the component has one: the callback would otherwise depend on it",
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  const cls = useMemo(() => {\n    document.body.className = 'p-4'\n    return cm.card\n  }, [])\n  return <div className={cls} />\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  const cls = useMemo(() => {\n    const cm = getClassMap()\n    document.body.className = cm.sp('p', 4)\n    return cm.card\n  }, [])\n  return <div className={cls} />\n}",
      errors: [calls('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: "a hook's callback that returns an expression does not use the component's `cm` either: the calls are made on getClassMap()",
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  const cls = useMemo(() => cn('p-4'), [])\n  return <div className={cm.cn(cls)} />\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  const cls = useMemo(() => cn(getClassMap().sp('p', 4)), [])\n  return <div className={cm.cn(cls)} />\n}",
      errors: [calls('p-4', "getClassMap().sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: "a hook's callback that lists `cm` among its dependencies keeps using that one: it is a dependency it declared",
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge() {\n  const cm = getClassMap()\n  const Row = useMemo(\n    () =>\n      function Row() {\n        return <td className="p-4" />\n      },\n    [cm],\n  )\n  return <Row />\n}',
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  const Row = useMemo(\n    () =>\n      function Row() {\n        return <td className={cm.sp('p', 4)} />\n      },\n    [cm],\n  )\n  return <Row />\n}",
      errors: [calls('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: "a hook's callback that returns an expression takes the calls on getClassMap(): nothing depends on a name outside it",
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cls = useMemo(() => cn('p-4'), [])\n  return <div className={cls} />\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cls = useMemo(() => cn(getClassMap().sp('p', 4)), [])\n  return <div className={cls} />\n}",
      errors: [calls('p-4', "getClassMap().sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'a callback of a list, inside a callback of a hook, keeps a declaration of its own',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nfunction Badge({ items }) {\n  const rows = useMemo(\n    () =>\n      items.map((item) => {\n        return (\n          <li key={item} className="p-4">\n            {item}\n          </li>\n        )\n      }),\n    [items],\n  )\n  return rows\n}',
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge({ items }) {\n  const rows = useMemo(\n    () =>\n      items.map((item) => {\n        const cm = getClassMap()\n        return (\n          <li key={item} className={cm.sp('p', 4)}>\n            {item}\n          </li>\n        )\n      }),\n    [items],\n  )\n  return rows\n}",
      errors: [calls('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'the declaration ends as the file ends its statements',
      code: 'import { getClassMap } from "@molecule/app-ui";\nfunction Badge() {\n  const chipClass = "p-4";\n  return <div className={chipClass} />;\n}',
      output:
        'import { getClassMap } from "@molecule/app-ui";\nfunction Badge() {\n  const cm = getClassMap();\n  const chipClass = cm.sp(\'p\', 4);\n  return <div className={chipClass} />;\n}',
      errors: [calls('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'a `cm` the function uses without a declaration is not shadowed: the calls are made on getClassMap()',
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  return <div className={cn('flex', cm.extra)} />\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  return <div className={cn(getClassMap().flex(), cm.extra)} />\n}",
      errors: [calls('flex', 'getClassMap().flex()')],
      options: tailwindMode,
    },
    {
      name: 'an arrow that returns an expression has no place for the declaration: the calls are made on getClassMap()',
      code: 'import { getClassMap } from \'@molecule/app-ui\'\nconst Badge = () => <div className="flex" />',
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst Badge = () => <div className={getClassMap().flex()} />",
      errors: [calls('flex', 'getClassMap().flex()')],
      options: tailwindMode,
    },
    {
      name: '`getClassMap` joins the other names the file takes from the class map',
      code: "import { cn } from '@molecule/app-ui'\nfunction Badge() {\n  return <div className={cn('flex')} />\n}",
      output:
        "import { cn, getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  return <div className={cn(cm.flex())} />\n}",
      errors: [calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: 'with no such import, one is written the way the file writes its imports',
      code: 'import x from "a";\nfunction Badge() {\n  return <div className={cn("flex")} />\n}',
      output:
        'import x from "a";\nimport { getClassMap } from "@molecule/app-ui";\nfunction Badge() {\n  const cm = getClassMap();\n  return <div className={cn(cm.flex())} />\n}',
      errors: [calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: 'a class with no call is named, not rewritten; the calls beside it are still written',
      code: component("return <div className={cn('flex', 'rounded-xl')} />"),
      output: component("return <div className={cn(cm.flex(), 'rounded-xl')} />"),
      errors: [calls('flex', 'cm.flex()'), noCall('rounded-xl')],
      options: tailwindMode,
    },
    {
      name: 'one string mixing a class with no call and calls, inside a composer: each part becomes an argument',
      code: component("return <div className={cn('p-4 chart-tooltip rounded-xl flex')} />"),
      output: component(
        "return <div className={cn(cm.sp('p', 4), 'chart-tooltip rounded-xl', cm.flex())} />",
      ),
      errors: [partly('rounded-xl', "cm.sp('p', 4), cm.flex()")],
      options: tailwindMode,
    },
    {
      name: 'one string mixing a class with no call and calls, anywhere else: named, not rewritten',
      code: component('return <div className="p-4 rounded-xl" />'),
      errors: [partly('rounded-xl', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'a class list joined to a value beside it keeps the whitespace that joins them: without it the last class and the first of the next value become one word',
      code: component("return <div className={'p-4 ' + tone} />"),
      output: component("return <div className={cm.sp('p', 4) + ' ' + tone} />"),
      errors: [calls('p-4', "cm.sp('p', 4) + ' '")],
      options: tailwindMode,
    },
    {
      name: 'a class list appended to a call keeps the space between them, and is the composer over its classes',
      code: component("return <div className={cm.textSize('sm') + ' gap-4 p-4'} />"),
      output: component(
        "return <div className={cm.textSize('sm') + ' ' + cm.cn(cm.gap(4), cm.sp('p', 4))} />",
      ),
      errors: [calls('gap-4 p-4', "' ' + cm.cn(cm.gap(4), cm.sp('p', 4))")],
      options: tailwindMode,
    },
    {
      name: 'a class list another value is joined to keeps the whitespace before it',
      code: component("return <div className={base + ' p-4'} />"),
      output: component("return <div className={base + ' ' + cm.sp('p', 4)} />"),
      errors: [calls('p-4', "' ' + cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'a class list between two values keeps the whitespace on both sides',
      code: component("return <div className={base + ' p-4 ' + tone} />"),
      output: component("return <div className={base + ' ' + cm.sp('p', 4) + ' ' + tone} />"),
      errors: [calls('p-4', "' ' + cm.sp('p', 4) + ' '")],
      options: tailwindMode,
    },
    {
      name: 'a branch of a condition joined to a value beside it keeps its space where the branch stands: `+` binds tighter than `?:`',
      code: component("return <div className={(dense ? 'p-4 ' : 'gap-4 ') + tone} />"),
      output: component(
        "return <div className={(dense ? cm.sp('p', 4) + ' ' : cm.gap(4) + ' ') + tone} />",
      ),
      errors: [calls('p-4', "cm.sp('p', 4) + ' '"), calls('gap-4', "cm.gap(4) + ' '")],
      options: tailwindMode,
    },
    {
      name: 'what an appending assignment adds keeps the whitespace that separates it from what is there',
      code: component("el.className += ' p-4'"),
      output: component("el.className += ' ' + cm.sp('p', 4)"),
      errors: [calls('p-4', "' ' + cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'the whitespace is written as the file wrote it, a newline included',
      code: component("return <div className={'p-4\\n' + tone} />"),
      output: component("return <div className={cm.sp('p', 4) + '\\n' + tone} />"),
      errors: [calls('p-4', "cm.sp('p', 4) + '\\n'")],
      options: tailwindMode,
    },
    {
      name: 'joined with no whitespace at its edge, the string is rewritten as it stands: nothing is joined by that edge',
      code: component("return <div className={'p-4' + tone} />"),
      output: component("return <div className={cm.sp('p', 4) + tone} />"),
      errors: [calls('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'a class with no call, in a list joined to a value beside it, stays as an argument beside the calls',
      code: component("return <div className={'p-4 rounded-xl ' + tone} />"),
      output: component(
        "return <div className={cm.cn(cm.sp('p', 4), 'rounded-xl') + ' ' + tone} />",
      ),
      errors: [partly('rounded-xl', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'a class with no call in a joined list that cannot be rewritten is named without calls: written in the string’s place, they would drop the whitespace',
      code: "const chipClass = 'flex rounded-xl ' + tone",
      errors: [noCall('rounded-xl')],
      options: tailwindMode,
    },
    {
      name: 'a colour the app defines but has not declared for the type checker is named with the declaration to add alongside supported utility calls, and nothing is written',
      code: component('return <div className="bg-accent text-on-accent p-4" />'),
      errors: [
        {
          messageId: 'appColour',
          data: {
            text: 'bg-accent text-on-accent p-4',
            colours: "'accent', 'on-accent'",
            declare: "'accent': true; 'on-accent': true",
          },
        },
        calls('p-4', "cm.sp('p', 4)"),
      ],
      output: null,
      options: tailwindMode,
      settings: appColours([], ['accent', 'on-accent']),
    },
    {
      name: 'a colour the app has declared, which this class map cannot read, is named as any other class without a call',
      code: component('return <div className="bg-accent text-on-accent p-4" />'),
      errors: [partly('bg-accent text-on-accent', "cm.sp('p', 4)")],
      options: tailwindMode,
      settings: appColours(['accent', 'on-accent'], []),
    },
    {
      name: 'a list joined to a value beside it, built as the module loads: the calls are named with the whitespace that joins them',
      code: "const KEY_BASE = 'flex gap-4 ' + suffix",
      errors: [constant('flex gap-4', "cm.cn(cm.flex(), cm.gap(4)) + ' '")],
      options: tailwindMode,
    },
    {
      name: 'a list only a name does not vouch for, joined to a value beside it: the whitespace that joins them stays',
      code: component("const look = 'p-4 ' + tone\n  return <div className={look} />"),
      output: component(
        "const look = cm.sp('p', 4) + ' ' + tone\n  return <div className={look} />",
      ),
      errors: [calls('p-4', "cm.sp('p', 4) + ' '")],
      options: tailwindMode,
    },
    {
      name: 'a list the composer would change is joined as it stood: its merger would drop a class the list keeps',
      code: component('return <div className="flex gap-4" />'),
      output: component("return <div className={[cm.flex(), cm.gap(4)].join(' ')} />"),
      errors: [calls('flex gap-4', "[cm.flex(), cm.gap(4)].join(' ')")],
      options: tailwindMode,
      settings: merging([['flex', 'gap-4']]),
    },
    {
      name: 'a list the composer leaves as it stands is written as its arguments',
      code: component('return <div className="flex gap-4" />'),
      output: component('return <div className={cm.cn(cm.flex(), cm.gap(4))} />'),
      errors: [calls('flex gap-4', 'cm.cn(cm.flex(), cm.gap(4))')],
      options: tailwindMode,
      settings: merging([['p-4', 'gap-4']]),
    },
    {
      name: "a composer's own argument becomes separate arguments, whatever its merger does: it merged these classes already",
      code: component("return <div className={cm.cn(cm.card, 'flex gap-4')} />"),
      output: component('return <div className={cm.cn(cm.card, cm.flex(), cm.gap(4))} />'),
      errors: [calls('flex gap-4', 'cm.flex(), cm.gap(4)')],
      options: tailwindMode,
      settings: merging([['flex', 'gap-4']]),
    },
    {
      name: 'a branch inside a composer’s argument was never merged with its own classes: a list the merger would change there is joined as it stood',
      code: component("return <div className={cm.cn(cm.card, dense ? 'flex gap-4' : 'idle')} />"),
      output: component(
        "return <div className={cm.cn(cm.card, dense ? [cm.flex(), cm.gap(4)].join(' ') : 'idle')} />",
      ),
      errors: [calls('flex gap-4', "[cm.flex(), cm.gap(4)].join(' ')")],
      options: tailwindMode,
      settings: merging([['flex', 'gap-4']]),
    },
    {
      name: 'a list joined to a value beside it that the merger would change is joined both ways: as it stood, then to the value',
      code: component("return <div className={'flex gap-4 ' + tone} />"),
      output: component("return <div className={[cm.flex(), cm.gap(4)].join(' ') + ' ' + tone} />"),
      errors: [calls('flex gap-4', "[cm.flex(), cm.gap(4)].join(' ') + ' '")],
      options: tailwindMode,
      settings: merging([['flex', 'gap-4']]),
    },
    {
      name: "where the workspace's reading does not say what the composer does, the composer is written: an app without the reading has no merger",
      code: component('return <div className="p-4 gap-4" />'),
      output: component("return <div className={cm.cn(cm.sp('p', 4), cm.gap(4))} />"),
      errors: [calls('p-4 gap-4', "cm.cn(cm.sp('p', 4), cm.gap(4))")],
      options: tailwindMode,
    },
    {
      name: 'a class the map has no call for is reported without calls and left as it is',
      code: component("return <div className={cn('rounded-xl')} />"),
      errors: [noCall('rounded-xl')],
      options: tailwindMode,
    },
    {
      name: 'a bare word at the top of a module that only a name vouches for is named, as the function it could be, and never written',
      code: "const iconClass = 'flex'",
      errors: [deferred('flex', 'const iconClass = () => getClassMap().flex()')],
      options: tailwindMode,
    },
    {
      name: 'that `getClassMap` is imported already changes nothing: a call as the module loads would run before the app has a map',
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  return null\n}\n\nconst KEY_BASE = 'flex gap-4'",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  return null\n}\n\nconst KEY_BASE = () => getClassMap().cn(getClassMap().flex(), getClassMap().gap(4))",
      errors: [
        deferred(
          'flex gap-4',
          'const KEY_BASE = () => getClassMap().cn(getClassMap().flex(), getClassMap().gap(4))',
        ),
      ],
      options: tailwindMode,
    },
    {
      name: 'a value a module-level arrow returns is built when it is called: the call is made on getClassMap()',
      code: "import { getClassMap } from '@molecule/app-ui'\nexport const iconClass = () => cn('flex')",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nexport const iconClass = () => cn(getClassMap().flex())",
      errors: [calls('flex', 'getClassMap().flex()')],
      options: tailwindMode,
    },
    {
      name: 'a class a module-level tone map holds becomes a getter: it runs when the value is first read, after the app has bonded its map, and the map is imported',
      code: "const TONES = { error: 'bg-error', other: 'chart-tooltip' }",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TONES = { get error() { return getClassMap().bgColor('error') }, other: 'chart-tooltip' }",
      errors: [calls('bg-error', "get error() { return getClassMap().bgColor('error') }")],
      options: tailwindMode,
    },
    {
      name: 'a getter already bound to the class map at the top of the module uses that map',
      code: "const cm = getClassMap()\nconst TONES = { error: 'bg-error' }",
      output: "const cm = getClassMap()\nconst TONES = { error: cm.bgColor('error') }",
      errors: [calls('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a module-level property with a class the map has no call for keeps that class as an argument beside the calls',
      code: "const TONES = { error: 'bg-error rounded-xl' }",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TONES = { get error() { return getClassMap().cn(getClassMap().bgColor('error'), 'rounded-xl') } }",
      errors: [partly('rounded-xl', "getClassMap().bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a module-level object nested in a list, with a quoted key and a class list, becomes a getter the same way',
      code: "const ROWS = [{ 'tone-x': 'flex gap-4', icon: 'a' }]",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst ROWS = [{ get 'tone-x'() { return getClassMap().cn(getClassMap().flex(), getClassMap().gap(4)) }, icon: 'a' }]",
      errors: [
        calls(
          'flex gap-4',
          "get 'tone-x'() { return getClassMap().cn(getClassMap().flex(), getClassMap().gap(4)) }",
        ),
      ],
      options: tailwindMode,
    },
    {
      name: 'a value at the top of a module that is no property of an object literal is a function the module calls where it was read',
      code: "const TILE_EMPTY = 'flex gap-4'",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TILE_EMPTY = () => getClassMap().cn(getClassMap().flex(), getClassMap().gap(4))",
      errors: [
        deferred(
          'flex gap-4',
          'const TILE_EMPTY = () => getClassMap().cn(getClassMap().flex(), getClassMap().gap(4))',
        ),
      ],
      options: tailwindMode,
    },
    {
      name: 'a branch of a condition at the top of a module is no property value: it is named and left',
      code: "const TONES = { error: dense ? 'flex gap-4' : 'idle' }",
      errors: [constant('flex gap-4', 'cm.cn(cm.flex(), cm.gap(4))')],
      options: tailwindMode,
    },
    {
      name: 'a static field of a class holds an object as the module loads; its property becomes a getter the same way',
      code: "class Row {\n  static TONES = { error: 'bg-error' }\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nclass Row {\n  static TONES = { get error() { return getClassMap().bgColor('error') } }\n}",
      errors: [calls('bg-error', "get error() { return getClassMap().bgColor('error') }")],
      options: tailwindMode,
    },
    {
      name: 'where `cm` is bound at the top of the module, a class list there is rewritten: the module already asked for the map',
      code: "const cm = getClassMap()\nconst iconClass = 'flex gap-4'",
      output: 'const cm = getClassMap()\nconst iconClass = cm.cn(cm.flex(), cm.gap(4))',
      errors: [calls('flex gap-4', 'cm.cn(cm.flex(), cm.gap(4))')],
      options: tailwindMode,
    },
    {
      name: 'a `cm` declared further down is in its dead zone where the string stands: the calls are made on getClassMap()',
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cls = cn('flex')\n  const cm = getClassMap()\n  return <div className={cls} />\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cls = cn(getClassMap().flex())\n  const cm = getClassMap()\n  return <div className={cls} />\n}",
      errors: [calls('flex', 'getClassMap().flex()')],
      options: tailwindMode,
    },
    {
      name: 'a `cm` that is not the class map is not used',
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = useStyles()\n  return <div className={cn('flex')} />\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = useStyles()\n  return <div className={cn(getClassMap().flex())} />\n}",
      errors: [calls('flex', 'getClassMap().flex()')],
      options: tailwindMode,
    },
    {
      name: 'a template with holes is one list: its text becomes the calls and each hole the value it stands for, joined as the template joined them',
      code: component('return <div className={cn(`flex ${size}`)} />'),
      output: component("return <div className={cn([cm.flex(), size].join(' '))} />"),
      errors: [calls('flex', "[cm.flex(), size].join(' ')")],
      options: tailwindMode,
    },
    {
      // The string inside the hole is written first, where it stands; the list is written on the
      // next pass, and until then the text is reported part by part, as a template that is no list is.
      name: 'the text of a template that is no class stays as text, and a name with no call beside the calls; a class list of its own inside a hole is written where it stands, on the next pass',
      code: component(
        "return <div className={`${active ? 'p-4' : ''} flex gap-4 ${tone} chart-tip hover:bg-error`} />",
      ),
      output: component(
        "return <div className={`${active ? cm.sp('p', 4) : ''} flex gap-4 ${tone} chart-tip hover:bg-error`} />",
      ),
      errors: [
        calls('p-4', "cm.sp('p', 4)"),
        calls('flex gap-4', 'cm.cn(cm.flex(), cm.gap(4))'),
        calls('hover:bg-error', "cm.cn('chart-tip', cm.when({ on: 'hover' }).bgColor('error'))"),
      ],
      options: tailwindMode,
    },
    {
      // The string inside the hole keeps the whitespace that parts it from the text before it;
      // the template is written as the template joined them on the next pass (see the suite below).
      name: 'a hole glued to the text before it: the string inside keeps the whitespace that parts them',
      code: component('return <div className={`p-4${active ? " gap-4" : ""}`} />'),
      output: component('return <div className={`p-4${active ? \' \' + cm.gap(4) : ""}`} />'),
      errors: [calls('p-4', "cm.sp('p', 4)"), calls('gap-4', "' ' + cm.gap(4)")],
      options: tailwindMode,
    },
    {
      name: 'a hole glued to the text after it: the string inside keeps the whitespace that parts them',
      code: component('return <div className={`${active ? "p-4 " : ""}gap-4`} />'),
      output: component("return <div className={`${active ? cm.sp('p', 4) + ' ' : \"\"}gap-4`} />"),
      errors: [calls('p-4', "cm.sp('p', 4) + ' '"), calls('gap-4', 'cm.gap(4)')],
      options: tailwindMode,
    },
    {
      name: 'a hole glued to the text with a value nothing can vouch for keeps the template to its parts, which are named and not written',
      code: component('return <div className={cn(`p-4${tone}gap-4`)} />'),
      errors: [calls('p-4', "cm.sp('p', 4)"), calls('gap-4', 'cm.gap(4)')],
      options: tailwindMode,
    },
    {
      name: 'a hole glued into a word makes the template no list: the text before the hole is named where it stands, and not written',
      code: component('return <div className={cn(`flex${size}`)} />'),
      errors: [calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: 'a part of a template that is no class keeps every part as it is: the class beside it is named and not written',
      code: component('return <div className={cn(`p-4 ${size} hello world`)} />'),
      errors: [calls('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: "a template's whitespace that is not one space stays as text of its own, and nothing joins the list",
      code: component('return <div className={`flex\n  ${size}`} />'),
      output: component("return <div className={[cm.flex(), '\\n  ', size].join('')} />"),
      errors: [calls('flex', "[cm.flex(), '\\n  ', size].join('')")],
      options: tailwindMode,
    },
    {
      name: 'a class the map has no call for in a template stays as text inside the list, and is named on its own',
      code: component('return <div className={cn(`flex rounded-xl ${size}`)} />'),
      output: component("return <div className={cn([cm.flex(), 'rounded-xl', size].join(' '))} />"),
      errors: [partly('rounded-xl', "[cm.flex(), 'rounded-xl', size].join(' ')")],
      options: tailwindMode,
    },
    {
      name: 'a template at the top of a module is named with the list it would become, and not written',
      code: 'const TILE = `p-4 ${size}`',
      errors: [constant('p-4', "[cm.sp('p', 4), size].join(' ')")],
      options: tailwindMode,
    },
    {
      name: 'a template at the top of a module that is an object’s property becomes a getter, as a string does',
      code: 'const TONES = { error: `bg-error ${size}` }',
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TONES = { get error() { return [getClassMap().bgColor('error'), size].join(' ') } }",
      errors: [
        calls(
          'bg-error',
          "get error() { return [getClassMap().bgColor('error'), size].join(' ') }",
        ),
      ],
      options: tailwindMode,
    },
    {
      name: 'a list joined from an array is class text by what it is joined into: each part is written where it stands',
      code: component("return <div className={[active ? 'p-4' : '', 'flex gap-4'].join(' ')} />"),
      output: component(
        "return <div className={[active ? cm.sp('p', 4) : '', cm.cn(cm.flex(), cm.gap(4))].join(' ')} />",
      ),
      errors: [calls('p-4', "cm.sp('p', 4)"), calls('flex gap-4', 'cm.cn(cm.flex(), cm.gap(4))')],
      options: tailwindMode,
    },
    {
      name: 'the same for a list some parts of which are left out before they are joined',
      code: component(
        "return <div className={[active && 'p-4', 'flex'].filter(Boolean).join(' ')} />",
      ),
      output: component(
        "return <div className={[active && cm.sp('p', 4), cm.flex()].filter(Boolean).join(' ')} />",
      ),
      errors: [calls('p-4', "cm.sp('p', 4)"), calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: 'and for what a mapping call returns for each item',
      code: component('return <div className={sizes.map((size) => `flex ${size}`)} />'),
      output: component(
        "return <div className={sizes.map((size) => [cm.flex(), size].join(' '))} />",
      ),
      errors: [calls('flex', "[cm.flex(), size].join(' ')")],
      options: tailwindMode,
    },
    {
      name: 'the class the map has no call for inside a joined list is reported on its own',
      code: component("return <div className={[cm.flex(), 'rounded-xl'].join(' ')} />"),
      errors: [noCall('rounded-xl')],
      options: tailwindMode,
    },
    {
      name: 'a property whose key is computed at the top of a module has nothing stable to be read through: it is named and left',
      code: 'const TONES = { [key]: "bg-error" }',
      errors: [constant('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a tone map a function reads is a getter still: the function runs after the app has bonded its map',
      code: "const TONES = { error: 'bg-error' }\nfunction Badge() {\n  return <div className={TONES.error} />\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TONES = { get error() { return getClassMap().bgColor('error') } }\nfunction Badge() {\n  return <div className={TONES.error} />\n}",
      errors: [calls('bg-error', "get error() { return getClassMap().bgColor('error') }")],
      options: tailwindMode,
    },
    {
      name: 'a tone map nested inside the map a module declares is a getter the same way',
      code: "const TONES = {\n  error: { icon: 'x', tone: 'bg-error' }\n}\nfunction Badge() {\n  return <div className={TONES.error.tone} />\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TONES = {\n  error: { icon: 'x', get tone() { return getClassMap().bgColor('error') } }\n}\nfunction Badge() {\n  return <div className={TONES.error.tone} />\n}",
      errors: [calls('bg-error', "get tone() { return getClassMap().bgColor('error') }")],
      options: tailwindMode,
    },
    {
      name: 'and an object inside a list a module declares',
      code: "const LINES = [{ key: 'a', tone: 'bg-error' }]\nfunction Badge() {\n  return <div className={LINES[0].tone} />\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst LINES = [{ key: 'a', get tone() { return getClassMap().bgColor('error') } }]\nfunction Badge() {\n  return <div className={LINES[0].tone} />\n}",
      errors: [calls('bg-error', "get tone() { return getClassMap().bgColor('error') }")],
      options: tailwindMode,
    },
    {
      name: 'the same when the module hands the map out as its default, which is no read of its values',
      code: "const TONES = { error: 'bg-error' }\nexport default TONES",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TONES = { get error() { return getClassMap().bgColor('error') } }\nexport default TONES",
      errors: [calls('bg-error', "get error() { return getClassMap().bgColor('error') }")],
      options: tailwindMode,
    },
    {
      name: 'a tone map the module reads as it loads would run the getter before the app has a map: it is named and left',
      code: "const TONES = { error: 'bg-error' }\nconst ALL = Object.values(TONES)",
      errors: [constant('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a literal a call takes may be read as the module loads, before the app has a map: it is named and left',
      code: "const TONES = Object.freeze({ error: 'bg-error' })",
      errors: [constant('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a part of a template at the top of a module is named as a value the module builds as it loads, where no call can stand',
      code: 'const TILE = `${a}${b} p-4`',
      errors: [constant('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'a getter that is there already runs after the app has bonded its map: a class with no call that it returns is named, with the calls beside it',
      code: "const TONES = {\n  get error() {\n    return 'bg-error rounded-xl'\n  }\n}",
      errors: [partly('rounded-xl', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a class a getter that is there already returns is written in place, and the map declared inside it',
      code: "const TONES = {\n  get error() {\n    return 'bg-error'\n  }\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TONES = {\n  get error() {\n    const cm = getClassMap()\n    return cm.bgColor('error')\n  }\n}",
      errors: [calls('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'the same for a method of an object at the top of a module',
      code: "const TONES = {\n  error() {\n    return 'bg-error'\n  }\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TONES = {\n  error() {\n    const cm = getClassMap()\n    return cm.bgColor('error')\n  }\n}",
      errors: [calls('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a constant the module declares for its own use becomes a function, called wherever it was read',
      code: "const TONE = 'bg-error'\nfunction badge(tone) {\n  return <div className={TONE} title={tone ?? TONE} data-tone={['x', TONE]} />\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TONE = () => getClassMap().bgColor('error')\nfunction badge(tone) {\n  return <div className={TONE()} title={tone ?? TONE()} data-tone={['x', TONE()]} />\n}",
      errors: [deferred('bg-error', "const TONE = () => getClassMap().bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a constant of several classes returns them through the composer',
      code: "const CARD = 'bg-error gap-4'\nfunction card() {\n  return CARD\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst CARD = () => getClassMap().cn(getClassMap().bgColor('error'), getClassMap().gap(4))\nfunction card() {\n  return CARD()\n}",
      errors: [
        deferred(
          'bg-error gap-4',
          "const CARD = () => getClassMap().cn(getClassMap().bgColor('error'), getClassMap().gap(4))",
        ),
      ],
      options: tailwindMode,
    },
    {
      name: 'a constant read as a shorthand property names both the property and the call',
      code: "const TONE = 'bg-error'\nfunction badge() {\n  return { TONE, other: TONE, [TONE]: 1 }\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TONE = () => getClassMap().bgColor('error')\nfunction badge() {\n  return { TONE: TONE(), other: TONE(), [TONE()]: 1 }\n}",
      errors: [deferred('bg-error', "const TONE = () => getClassMap().bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: "a constant another module may read is another module's string: it is named and left",
      code: "export const TONE = 'bg-error'\nfunction badge() {\n  return TONE\n}",
      errors: [constant('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a constant the module reads as it loads has no later moment to be a function in: it is named and left',
      code: "const TONE = 'bg-error'\nconst TONES = [TONE]\nfunction badge() {\n  return TONES\n}",
      errors: [constant('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a constant read in a way a call would change is named and left',
      code: "const TONE = 'bg-error'\nfunction badge() {\n  return TONE.length\n}",
      errors: [constant('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a list the module reads as a whole is named and left',
      code: "const SIZES = ['gap-4', 'bg-error']\nfunction bars() {\n  return SIZES.map((size) => size)\n}",
      errors: [constant('gap-4', 'cm.gap(4)'), constant('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a list with an element that is no class list is named and left: the elements are read alike',
      code: "const SIZES = ['gap-4', 'label']\nfunction bars(i) {\n  return SIZES[i]\n}",
      errors: [constant('gap-4', 'cm.gap(4)')],
      options: tailwindMode,
    },
    {
      name: 'a static class attribute inside an inline template is markup: reported, never rewritten',
      code: 'const template = \'<div class="flex"></div>\'',
      errors: [noCall('flex')],
      options: tailwindMode,
    },
    {
      name: 'a test asserts on class text against its own stand-in, so it is reported and never rewritten',
      code: "expect(el.className).toContain('flex')",
      filename: TEST_FILE,
      errors: [noCall('flex')],
      options: tailwindMode,
    },
  ],
})

const typescriptTester = new RuleTester({
  languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
  settings,
})

typescriptTester.run('no-raw-class-names (the calls, in TypeScript)', noRawClassNames, {
  valid: [
    {
      name: "an interface's member is a type's: `'p-4': boolean` names no class list to report",
      code: "interface Variants {\n  'p-4': boolean\n  flex: boolean\n  'gap-4'(size: number): string\n}",
      options: tailwindMode,
    },
    {
      name: 'a type literal and a property signature are types, as an interface is',
      code: "type Variants = { 'p-4': boolean; flex: { rounded(): void } }",
      options: tailwindMode,
    },
    {
      name: 'a list at the top of a module joined from an array: a bare word is never read there',
      code: "const ROWS = ['flex', 'idle']",
      options: tailwindMode,
    },
  ],
  invalid: [
    {
      name: 'a list at the top of a module that the module itself reads as it loads has nothing to be read later through: it is named and left',
      code: "const SIZES = ['p-4', 'flex']\nconst FIRST = SIZES[0]",
      errors: [constant('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'a constant a type names stays a string: it is named and left',
      code: "const TONE = 'bg-error'\nfunction badge() {\n  type Name = typeof TONE\n  return TONE\n}",
      errors: [constant('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a constant with a type written for it is named and left',
      code: "const TONE: string = 'bg-error'\nfunction badge() {\n  return TONE\n}",
      errors: [constant('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a literal under an assertion of `const` is replaced as that assertion: a call cannot stand under one',
      code: component("return <div className={'flex' as const} />"),
      output: component('return <div className={cm.flex()} />'),
      errors: [calls('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: 'a literal under an assertion of `const` in a property the module builds as it loads becomes a getter, as a string does',
      code: "const TONES = [{ ok: 'bg-error' as const }]\nfunction badge() {\n  return TONES[0].ok\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst TONES = [{ get ok() { return getClassMap().bgColor('error') } }]\nfunction badge() {\n  return TONES[0].ok\n}",
      errors: [calls('bg-error', "get ok() { return getClassMap().bgColor('error') }")],
      options: tailwindMode,
    },
    {
      name: 'a list of class lists a declaration wraps in `as const` holds a function an element at a time, and keeps its assertion',
      code: "const ACCENTS = ['gap-4', 'bg-error'] as const\nfunction badge(i) {\n  return ACCENTS[i]\n}",
      // One element a pass: the fixes overlap through the import they each add.
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst ACCENTS = ['gap-4', () => getClassMap().bgColor('error')] as const\nfunction badge(i) {\n  return ACCENTS[i]\n}",
      errors: [
        deferred('gap-4', '() => getClassMap().gap(4)'),
        deferred('bg-error', "() => getClassMap().bgColor('error')"),
      ],
      options: tailwindMode,
    },
    {
      name: 'the length of a list may be read: the list of functions it becomes has the same',
      code: "const ACCENTS = ['gap-4', 'bg-error']\nfunction badge(i) {\n  return ACCENTS[i % ACCENTS.length]\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nconst ACCENTS = ['gap-4', () => getClassMap().bgColor('error')]\nfunction badge(i) {\n  return ACCENTS[i % ACCENTS.length]\n}",
      errors: [
        deferred('gap-4', '() => getClassMap().gap(4)'),
        deferred('bg-error', "() => getClassMap().bgColor('error')"),
      ],
      options: tailwindMode,
    },
    {
      name: 'a list read through an optional chain is named and left: called, the read would throw where it stood for nothing',
      code: "const ACCENTS = ['gap-4', 'bg-error']\nfunction badge(list) {\n  return ACCENTS?.[0]\n}",
      errors: [constant('gap-4', 'cm.gap(4)'), constant('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a tagged template keeps its template: the class is named and not rewritten',
      code: 'function Badge() {\n  return tw`p-4`\n}',
      errors: [calls('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'a static field is set as the module loads: the class is named and not rewritten',
      code: "class Row {\n  static iconClass = 'flex'\n}",
      errors: [constant('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: 'a static block runs as the module loads: the class is named and not rewritten',
      code: "class Row {\n  static {\n    register('p-4')\n  }\n}",
      errors: [constant('p-4', "cm.sp('p', 4)")],
      options: tailwindMode,
    },
    {
      name: 'an instance field is set after the app has bonded its map: the call is written',
      code: "class Row {\n  iconClass = 'flex gap-4'\n}",
      output:
        "import { getClassMap } from '@molecule/app-ui'\nclass Row {\n  iconClass = getClassMap().cn(getClassMap().flex(), getClassMap().gap(4))\n}",
      errors: [calls('flex gap-4', 'getClassMap().cn(getClassMap().flex(), getClassMap().gap(4))')],
      options: tailwindMode,
    },
    {
      name: 'a bare word an instance field holds is named and left: its name is all that says it is a class list',
      code: "class Row {\n  iconClass = 'flex'\n}",
      errors: [calls('flex', 'getClassMap().flex()')],
      options: tailwindMode,
    },
    {
      name: 'a list under a type assertion, joined to a value beside it, is parenthesized: the assertion stays the list’s',
      code: component("return <div className={('p-4 ' as string) + tone} />"),
      output: component("return <div className={((cm.sp('p', 4) + ' ') as string) + tone} />"),
      errors: [calls('p-4', "(cm.sp('p', 4) + ' ')")],
      options: tailwindMode,
    },
  ],
})

/** A component's code with its fixes applied, as `eslint --fix` leaves it. */
function fixed(code: string, workspace: Record<string, unknown> = settings): string {
  const linter = new Linter()
  const result = linter.verifyAndFix(code, {
    plugins: { standin: { rules: { raw: noRawClassNames } } },
    languageOptions,
    settings: workspace,
    rules: { 'standin/raw': ['error', { classes: 'tailwind' }] },
  })
  return result.output
}

/**
 * What a component's one class attribute renders, with a class map whose calls return their
 * classes; its composer merges when told to, dropping `flex` beside `gap-4` as a merger drops the
 * earlier of two classes that conflict.
 */
function rendered(code: string, tone: string, dense: boolean, composerMerges = false): string {
  const attribute = /className=(?:"([^"]*)"|\{(.*)\})/.exec(code)
  if (attribute?.[1] !== undefined) return attribute[1]
  return new Function('cm', 'tone', 'base', 'dense', `return ${attribute?.[2]}`)(
    classMapOf(composerMerges),
    tone,
    'bg-error',
    dense,
  )
}

/** A class map whose calls return their classes; its composer merges when told to. */
function classMapOf(composerMerges: boolean): Record<string, unknown> {
  const classes: Record<string, string> = {
    flex: 'flex',
    gap: 'gap-4',
    sp: 'p-4',
    textSize: 'text-sm',
    bgColor: 'bg-error',
  }
  return new Proxy(classes, {
    get: (map, name) =>
      name === 'cn'
        ? (...parts: string[]) => {
            const kept =
              composerMerges && parts.includes('flex') && parts.includes('gap-4')
                ? parts.filter((part) => part !== 'flex')
                : parts
            return kept.join(' ')
          }
        : () => map[String(name)],
  })
}

/**
 * What a component's one class attribute renders, for every combination of the values given to the
 * names its expression reads.
 */
function renders(code: string, values: Record<string, unknown[]>): string[] {
  // What the attribute's braces hold, found by matching them: a template may hold a line break.
  const start = code.indexOf('className={') + 'className={'.length
  let depth = 1
  let end = start
  for (; depth && end < code.length; end++) {
    if (code[end] === '{') depth += 1
    else if (code[end] === '}') depth -= 1
  }
  const expression = code.slice(start, end - 1)
  const names = Object.keys(values)
  const rows = names.reduce<unknown[][]>(
    (soFar, name) => soFar.flatMap((row) => values[name].map((value) => [...row, value])),
    [[]],
  )
  const composer = (...parts: string[]) => parts.join(' ')
  return rows.map(
    (row) =>
      new Function('cm', 'cn', ...names, `return ${expression}`)(
        classMapOf(false),
        composer,
        ...row,
      ) as string,
  )
}

describe('a list built from parts: a template with holes, or a list joined', () => {
  // Without the whitespace between its parts, two classes become one word, or none.
  const values = {
    size: ['flex', 'p-4', 'text-primary', ' '],
    tone: ['flex', '', 'bg-error'],
    active: [true, false],
    base: ['bg-error', ''],
    sizes: [['flex', 'p-4'], []],
  }
  const bodies = [
    'return <div className={`flex ${size}`} />',
    'return <div className={`p-4 ${tone} gap-4`} />',
    'return <div className={`${active ? "p-4" : ""} flex gap-4 ${tone} chart-tip`} />',
    'return <div className={`flex\n  ${size}`} />',
    'return <div className={` ${size} p-4`} />',
    'return <div className={`flex rounded-xl ${size}`} />',
    'return <div className={[active ? "p-4" : "", "flex gap-4"].join(" ")} />',
    'return <div className={[active && "p-4", "flex"].filter(Boolean).join(" ")} />',
    'return <div className={sizes.map((size) => `flex ${size}`).join(" ")} />',
    // A hole glued to the text beside it, whose own value keeps the two apart (found 2026-12-08 in
    // a photo gallery: the last photo lost its blur, and with it its fit, to a glued class name).
    'return <div className={`p-4${active ? " flex gap-4" : ""}`} />',
    'return <div className={`${active ? "p-4 " : ""}flex`} />',
    'return <div className={`p-4${active ? " flex" : ""}gap-4`} />',
    'return <div className={`flex ${active ? "p-4" : " gap-4"} p-4`} />',
    // The edge of a string that has a value beside it inside a list, and beside the list.
    'return <div className={[active ? "p-4 " : "", "flex"].join(" ")} />',
    'return <div className={base + [active ? " p-4" : "", "flex"].join(" ")} />',
    'return <div className={base + `${active ? " p-4" : ""}`} />',
    'return <div className={`${active ? "p-4" : ""} ${base}`} />',
  ]

  it('renders the same after the fix, for every value of its parts', () => {
    for (const body of bodies) {
      const before = component(body)
      const after = fixed(before)
      expect(after, body).not.toBe(before)
      expect(renders(after, values), body).toEqual(renders(before, values))
    }
  })

  it('is left as it is where its parts cannot be told apart: two holes with nothing between them, or a part that is no class', () => {
    for (const body of [
      'return <div className={cn(`${base}${tone} p-4`)} />',
      'return <div className={cn(`p-4 ${size} hello world`)} />',
    ]) {
      const before = component(body)
      expect(fixed(before), body).toBe(before)
    }
  })
})

describe('a class list joined to a value beside it', () => {
  it('renders the same after the fix, for every value of what it is joined to', () => {
    // Without the whitespace that joined them, `p-4` and what follows become one word.
    const bodies = [
      "return <div className={'p-4 ' + tone} />",
      "return <div className={base + ' p-4'} />",
      "return <div className={base + ' p-4 ' + tone} />",
      "return <div className={cm.textSize('sm') + ' gap-4 p-4'} />",
      "return <div className={(dense ? 'p-4 ' : 'gap-4 ') + tone} />",
    ]
    for (const body of bodies) {
      const before = component(body)
      const after = fixed(before)
      expect(after, body).not.toBe(before)
      for (const tone of ['', 'flex', 'text-primary'])
        for (const dense of [true, false])
          expect(rendered(after, tone, dense), `${body} / ${JSON.stringify(tone)}`).toBe(
            rendered(before, tone, dense),
          )
    }
  })
})

describe('a class list the composer would change', () => {
  it('renders the same after the fix, in an app whose composer merges', () => {
    // A merger drops the earlier of two classes that conflict: written as its arguments, the list
    // would lose one.
    const bodies = [
      'return <div className="flex gap-4" />',
      "return <div className={dense ? 'flex gap-4' : 'idle'} />",
      "return <div className={'flex gap-4 ' + tone} />",
    ]
    for (const body of bodies) {
      const before = component(body)
      const after = fixed(before, merging([['flex', 'gap-4']]))
      expect(after, body).not.toBe(before)
      expect(after, body).toContain("[cm.flex(), cm.gap(4)].join(' ')")
      for (const tone of ['', 'text-primary'])
        for (const dense of [true, false])
          expect(rendered(after, tone, dense, true), `${body} / ${dense}`).toBe(
            rendered(before, tone, dense, true),
          )
    }
  })

  it('renders the same where the composer leaves the list as it stands', () => {
    // The workspace says its composer keeps this list; the composer of this stand-in keeps it too.
    const before = component('return <div className="flex gap-4" />')
    const after = fixed(before, merging([['p-4', 'gap-4']]))
    expect(after).toContain('cm.cn(cm.flex(), cm.gap(4))')
    expect(rendered(after, '', false)).toBe(rendered(before, '', false))
  })
})

describe('a tone map at the top of a module', () => {
  /**
   * Loads a module's code with a class map that counts how often it is asked for, and reads what
   * it made once the caller asks.
   */
  function loaded(code: string): {
    asked: () => number
    keys: () => string[]
    read: () => string
  } {
    let asked = 0
    const later: { keys?: () => string[]; read?: () => string } = {}
    const body = code
      .replace(/^import .*$/m, '')
      .concat('\nlater.keys = () => Object.keys(TONES)\nlater.read = () => TONES.error')
    new Function('getClassMap', 'later', body)(() => {
      asked += 1
      return classMapOf(false)
    }, later)
    return {
      asked: () => asked,
      keys: () => later.keys?.() ?? [],
      read: () => later.read?.() ?? '',
    }
  }

  it('asks for the class map when its value is read, never as the module loads, and gives the same class', () => {
    const before =
      "const TONES = { error: 'bg-error' }\nfunction badge() {\n  return TONES.error\n}"
    const after = fixed(before)
    expect(after).toContain('get error()')
    const first = loaded(before)
    const second = loaded(after)
    // Listing the keys of a map reads none of its values.
    expect(second.keys()).toEqual(first.keys())
    expect(second.asked()).toBe(0)
    const read = second.read()
    expect(read).toBe(first.read())
    expect(read).toBe('bg-error')
    // Each read asks the class map once.
    expect(second.asked()).toBe(1)
  })
})

describe('a constant or a list at the top of a module', () => {
  /** What the fix writes of code parsed as TypeScript, in as many passes as it takes. */
  function fixedAsTypeScript(code: string): string {
    const linter = new Linter()
    return linter.verifyAndFix(code, {
      plugins: { standin: { rules: { raw: noRawClassNames } } },
      languageOptions: { ...languageOptions, parser: tseslint.parser },
      settings,
      rules: { 'standin/raw': ['error', { classes: 'tailwind' }] },
    }).output
  }

  /**
   * Loads a module's code with a class map that counts how often it is asked for, and reads its
   * constant and its list once the caller asks: as the code writes each read.
   */
  function loaded(code: string, calls: boolean): { asked: () => number; read: () => string[] } {
    let asked = 0
    const later: { read?: () => string[] } = {}
    const read = calls ? 'TONE(), HEIGHTS[1](), HEIGHTS[0]()' : 'TONE, HEIGHTS[1], HEIGHTS[0]'
    const body = code.replace(/^import .*$/m, '').concat(`\nlater.read = () => [${read}]`)
    new Function('getClassMap', 'later', body)(() => {
      asked += 1
      return classMapOf(false)
    }, later)
    return { asked: () => asked, read: () => later.read?.() ?? [] }
  }

  const before =
    "const TONE = 'bg-error'\nconst HEIGHTS = ['gap-4', 'bg-error']\nfunction bars(i) {\n  return <div className={HEIGHTS[i]} style={{ height: HEIGHTS[0] }} />\n}"
  // The same, without markup, for a JavaScript loader to run.
  const plain =
    "const TONE = 'bg-error'\nconst HEIGHTS = ['gap-4', 'bg-error']\nfunction bars(i) {\n  return [TONE, HEIGHTS[i], HEIGHTS[0]]\n}"

  it('makes the constant a function, and each element of a list of class lists one, called where each was read', () => {
    const after = fixed(before)
    expect(fixed(after)).toBe(after)
    expect(after).toBe(
      "import { getClassMap } from '@molecule/app-ui'\nconst TONE = () => getClassMap().bgColor('error')\nconst HEIGHTS = [() => getClassMap().gap(4), () => getClassMap().bgColor('error')]\nfunction bars(i) {\n  return <div className={HEIGHTS[i]()} style={{ height: HEIGHTS[0]() }} />\n}",
    )
  })

  it('asks for the class map when a function is called, never as the module loads, and gives the same values', () => {
    const first = loaded(plain, false)
    const second = loaded(fixed(plain), true)
    expect(second.asked()).toBe(0)
    const read = second.read()
    expect(read).toEqual(first.read())
    expect(read).toEqual(['bg-error', 'bg-error', 'gap-4'])
    // Each call asks the class map once.
    expect(second.asked()).toBe(3)
  })

  it('gives the objects of a list a declaration wraps in `as const` getters', () => {
    const after = fixedAsTypeScript(
      "const PRESETS = [{ key: 'a', tone: 'bg-error' }, { key: 'b', tone: 'bg-error' }] as const",
    )
    expect(fixedAsTypeScript(after)).toBe(after)
    expect(after).toBe(
      "import { getClassMap } from '@molecule/app-ui'\nconst PRESETS = [{ key: 'a', get tone() { return getClassMap().bgColor('error') } }, { key: 'b', get tone() { return getClassMap().bgColor('error') } }] as const",
    )
  })

  it('gives a list of class lists a declaration wraps in `as const` a function an element, and keeps its assertion', () => {
    const after = fixedAsTypeScript(
      "const ACCENTS = ['gap-4', 'bg-error'] as const\nfunction badge(i) {\n  return ACCENTS[i]\n}",
    )
    expect(fixedAsTypeScript(after)).toBe(after)
    expect(after).toBe(
      "import { getClassMap } from '@molecule/app-ui'\nconst ACCENTS = [() => getClassMap().gap(4), () => getClassMap().bgColor('error')] as const\nfunction badge(i) {\n  return ACCENTS[i]()\n}",
    )
  })

  it('gives the list of functions the length the list of strings had, where that is read', () => {
    const before =
      "const ACCENTS = ['gap-4', 'bg-error']\nfunction badge(i) {\n  return ACCENTS[i % ACCENTS.length]\n}"
    const after = fixed(before)
    expect(fixed(after)).toBe(after)
    expect(after).toBe(
      "import { getClassMap } from '@molecule/app-ui'\nconst ACCENTS = [() => getClassMap().gap(4), () => getClassMap().bgColor('error')]\nfunction badge(i) {\n  return ACCENTS[i % ACCENTS.length]()\n}",
    )
    const lengths = (code: string) =>
      [0, 1, 2, 3].map((i) =>
        new Function('getClassMap', 'i', `${code.replace(/^import .*$/m, '')}\nreturn badge(i)`)(
          () => classMapOf(false),
          i,
        ),
      )
    expect(lengths(after)).toEqual(lengths(before))
  })

  it('writes a template with a hole glued to its text as the template joined them, once the string inside the hole is written', () => {
    const cases: [string, string][] = [
      [
        'return <div className={`p-4${active ? " gap-4" : ""}`} />',
        "return <div className={cm.sp('p', 4) + (active ? ' ' + cm.gap(4) : \"\")} />",
      ],
      [
        'return <div className={`${active ? "p-4 " : ""}gap-4`} />',
        "return <div className={(active ? cm.sp('p', 4) + ' ' : \"\") + cm.gap(4)} />",
      ],
      // What the template rendered, it renders still: there two of the classes were one word.
      [
        'return <div className={`p-4${active ? " gap-4" : ""}flex`} />',
        "return <div className={cm.sp('p', 4) + (active ? ' ' + cm.gap(4) : \"\") + cm.flex()} />",
      ],
      [
        'return <div className={`${active ? "p-4" : ""} flex gap-4 ${tone}`} />',
        "return <div className={[active ? cm.sp('p', 4) : \"\", cm.flex(), cm.gap(4), tone].join(' ')} />",
      ],
    ]
    for (const [body, expected] of cases) {
      const after = fixed(component(body))
      expect(fixed(after), body).toBe(after)
      expect(after, body).toBe(component(expected))
    }
  })
})

describe('single-pass diagnostics for undeclared tokens alongside other remedies', () => {
  const combinedCalls: Record<string, string> = {
    ...CALLS,
    'md:flex': "cm.when({ bp: 'md' }).flex()",
  }
  const combinedClasses = [
    ...Object.keys(combinedCalls),
    'rounded-xl',
    'h-0.5',
    'bg-accent',
    'text-on-accent',
    "font-['Inter']",
    'transform',
  ]
  const combinedSettings: Record<string, unknown> = {
    'molecule-local': {
      tailwind: {
        isClass: (token: string) => combinedClasses.includes(token),
        isUtilityPrefix: (fragment: string) =>
          combinedClasses.some((name) => name.startsWith(fragment)),
      },
      classCallSource: (token: string) => combinedCalls[token] ?? null,
      undeclaredColours: (tokens: string[]) => {
        const missing = ['accent', 'on-accent'].filter((colour) =>
          tokens.some((token) => [`bg-${colour}`, `text-${colour}`].includes(token)),
        )
        return missing.length ? missing : null
      },
      undeclaredFonts: (tokens: string[]) => (tokens.includes("font-['Inter']") ? ['Inter'] : null),
      drawsNothing: (token: string) => token === 'transform',
    },
  }

  function lintPass(code: string) {
    const linter = new Linter()
    return linter.verify(code, {
      plugins: { standin: { rules: { raw: noRawClassNames } } },
      languageOptions,
      settings: combinedSettings,
      rules: { 'standin/raw': ['error', { classes: 'tailwind' }] },
    })
  }

  function fixPass(code: string) {
    const linter = new Linter()
    return linter.verifyAndFix(code, {
      plugins: { standin: { rules: { raw: noRawClassNames } } },
      languageOptions,
      settings: combinedSettings,
      rules: { 'standin/raw': ['error', { classes: 'tailwind' }] },
    })
  }

  it('reports appColour, appFont, and tailwindPartly together in pass 1 with no autofix', () => {
    const code = component(
      'return <div className="bg-accent font-[\'Inter\'] h-0.5 md:flex bg-error" />',
    )
    const messages = lintPass(code)
    expect(messages.map((m) => m.messageId)).toEqual(['appColour', 'appFont', 'tailwindPartly'])
    expect(messages[0]?.message).toContain("'accent'")
    expect(messages[1]?.message).toContain("'Inter'")
    expect(messages[2]?.message).toContain('"h-0.5"')
    expect(messages[2]?.message).toContain("cm.when({ bp: 'md' }).flex(), cm.bgColor('error')")
    expect(messages.every((m) => m.fix === undefined)).toBe(true)

    const result = fixPass(code)
    expect(result.fixed).toBe(false)
    expect(result.output).toBe(code)
  })

  it('also surfaces drawsNothing in pass 1 alongside undeclared color, undeclared font, and unsupported token', () => {
    const code = component(
      'return <div className="bg-accent font-[\'Inter\'] transform h-0.5 p-4" />',
    )
    const messages = lintPass(code)
    expect(messages.map((m) => m.messageId)).toEqual([
      'appColour',
      'appFont',
      'drawsNothing',
      'tailwindPartly',
    ])
    expect(messages[2]?.message).toContain('"transform"')
    expect(messages[3]?.message).toContain('"h-0.5"')
    expect(messages[3]?.message).toContain("cm.sp('p', 4)")
    expect(messages.every((m) => m.fix === undefined)).toBe(true)
  })

  it('reports all independent remedies in a template literal in pass 1 without duplicate reports', () => {
    const singleQuasi = component(
      "return <div className={`bg-accent font-['Inter'] h-0.5 p-4 ${extra}`} />",
    )
    const singleMessages = lintPass(singleQuasi)
    expect(singleMessages.map((m) => m.messageId)).toEqual([
      'appColour',
      'appFont',
      'tailwindPartly',
    ])
    expect(singleMessages[2]?.message).toContain('"h-0.5"')
    expect(singleMessages.every((m) => m.fix === undefined)).toBe(true)

    const splitQuasis = component(
      "return <div className={`bg-accent ${extra} font-['Inter'] h-0.5 p-4`} />",
    )
    const splitMessages = lintPass(splitQuasis)
    expect(splitMessages.map((m) => m.messageId)).toEqual([
      'appColour',
      'appFont',
      'tailwindPartly',
    ])
    expect(splitMessages.every((m) => m.fix === undefined)).toBe(true)
  })

  it('surfaces all remedies across separate elements in pass 1, autofixes supported utilities idempotently, and never rounds h-0.5', () => {
    const code = [
      "import { getClassMap } from '@molecule/app-ui'",
      'function Panel() {',
      '  const cm = getClassMap()',
      '  return (',
      '    <section className="md:flex p-4 gap-4">',
      '      <header className="bg-accent text-on-accent" />',
      '      <h2 className="font-[\'Inter\']" />',
      '      <hr className="h-0.5" />',
      '      <div className="glass-panel transform" />',
      '    </section>',
      '  )',
      '}',
    ].join('\n')

    const initial = lintPass(code)
    expect(initial.map((m) => m.messageId)).toEqual([
      'tailwindCalls',
      'appColour',
      'appFont',
      'tailwind',
      'drawsNothing',
    ])

    const firstFix = fixPass(code)
    expect(firstFix.fixed).toBe(true)
    expect(firstFix.output).toContain(
      "className={cm.cn(cm.when({ bp: 'md' }).flex(), cm.sp('p', 4), cm.gap(4))}",
    )
    expect(firstFix.output).toContain('className="glass-panel"')
    expect(firstFix.output).toContain('className="bg-accent text-on-accent"')
    expect(firstFix.output).toContain('className="font-[\'Inter\']"')
    expect(firstFix.output).toContain('className="h-0.5"')

    // Re-running autofix is idempotent and leaves only the unfixable remedies.
    const secondFix = fixPass(firstFix.output)
    expect(secondFix.fixed).toBe(false)
    expect(secondFix.output).toBe(firstFix.output)
    expect(secondFix.messages.map((m) => m.messageId)).toEqual(['appColour', 'appFont', 'tailwind'])
  })

  it('surfaces supported utility remedies in pass 1 alongside missing color or font declarations even when no unsupported utility is present', () => {
    const colorAndSupported = component('return <div className="bg-accent md:flex p-4" />')
    const colorMessages = lintPass(colorAndSupported)
    expect(colorMessages.map((m) => m.messageId)).toEqual(['appColour', 'tailwindCalls'])
    expect(colorMessages[0]?.message).toContain("'accent'")
    expect(colorMessages[1]?.message).toContain('"md:flex p-4"')
    expect(colorMessages[1]?.message).toContain(
      "cm.cn(cm.when({ bp: 'md' }).flex(), cm.sp('p', 4))",
    )
    expect(colorMessages.every((m) => m.fix === undefined)).toBe(true)

    const colorFix = fixPass(colorAndSupported)
    expect(colorFix.fixed).toBe(false)
    expect(colorFix.output).toBe(colorAndSupported)

    const fontSwitchAndSupported = component(
      'return <div className="font-[\'Inter\'] transform p-4" />',
    )
    const fontMessages = lintPass(fontSwitchAndSupported)
    expect(fontMessages.map((m) => m.messageId)).toEqual([
      'appFont',
      'drawsNothing',
      'tailwindCalls',
    ])
    expect(fontMessages[1]?.message).toContain('"transform"')
    expect(fontMessages[2]?.message).toContain("cm.sp('p', 4)")
    expect(fontMessages.every((m) => m.fix === undefined)).toBe(true)

    const tplColorAndSupported = component('return <div className={`bg-accent p-4 ${extra}`} />')
    const tplMessages = lintPass(tplColorAndSupported)
    expect(tplMessages.map((m) => m.messageId)).toEqual(['appColour', 'tailwindCalls'])
    expect(tplMessages[1]?.message).toContain("cm.sp('p', 4)")
    expect(tplMessages.every((m) => m.fix === undefined)).toBe(true)
  })
})
