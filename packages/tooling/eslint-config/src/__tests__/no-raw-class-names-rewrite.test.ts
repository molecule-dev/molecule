import { RuleTester } from 'eslint'
import tseslint from 'typescript-eslint'
import { describe, it } from 'vitest'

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

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
  settings,
})

ruleTester.run('no-raw-class-names (the calls, and the fix)', noRawClassNames, {
  valid: [],
  invalid: [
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
      name: 'a tone map only looks like class text: its shape cannot say what it is for, so the calls are named and it is left',
      code: component(
        "const TONES = { error: 'bg-error' }\n  return <div className={TONES.error} />",
      ),
      errors: [calls('bg-error', "cm.bgColor('error')")],
      options: tailwindMode,
    },
    {
      name: 'a string held under a name that does not say it is class text is named and left',
      code: component("const look = 'p-4'\n  return <div className={look} />"),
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
      name: 'a class the map has no call for is reported without calls and left as it is',
      code: component("return <div className={cn('rounded-xl')} />"),
      errors: [noCall('rounded-xl')],
      options: tailwindMode,
    },
    {
      name: 'at the top of a module no call is written: getClassMap() would run before a map is bonded',
      code: "const iconClass = 'flex'",
      errors: [constant('flex', 'cm.flex()')],
      options: tailwindMode,
    },
    {
      name: 'that `getClassMap` is imported already changes nothing: the call would run as the module loads, before the app has a map',
      code: "import { getClassMap } from '@molecule/app-ui'\nfunction Badge() {\n  const cm = getClassMap()\n  return null\n}\n\nconst KEY_BASE = 'flex gap-4'",
      errors: [constant('flex gap-4', 'cm.cn(cm.flex(), cm.gap(4))')],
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
      name: 'a class a module-level tone map holds, every one with a call, is named and left for a function',
      code: "const TONES = { error: 'bg-error' }",
      errors: [constant('bg-error', "cm.bgColor('error')")],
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
      name: 'a template with holes is read part by part, and stays',
      code: component('return <div className={cn(`flex ${size}`)} />'),
      errors: [calls('flex', 'cm.flex()')],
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
  valid: [],
  invalid: [
    {
      name: '`as const` may hold a literal only: the class is named and not rewritten',
      code: component("return <div className={'flex' as const} />"),
      errors: [calls('flex', 'cm.flex()')],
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
  ],
})
