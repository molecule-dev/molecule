// Read the TypeScript class maps in isolation. Keep all runtime code native.
import { rename, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
const root = fileURLToPath(new URL('../', import.meta.url))
const app = join(root, '../packages/app')
const temp = await mkdtemp(join(tmpdir(), 'swift-class-map-'))
try {
  const modules = [
    'core/styling/src/utilities',
    ...[
      'classMap',
      'components',
      'layout',
      'primitives',
      'primitiveSpecs',
      'primitiveMembers',
      'tokens.generated',
    ].map((file) => 'bonds/ui/tailwind/src/' + file),
    ...['classMap', 'device', 'split', 'fontSizes'].map(
      (file) => 'bonds/ui/nativewind/src/' + file,
    ),
  ]
  const local = (ref) => join(temp, ref.replaceAll('/', '_') + '.mjs')
  for (const ref of modules) {
    const path = join(app, ref + '.ts')
    const source = await readFile(path, 'utf8')
    let js = stripTypeScriptTypes(source)
      .replace(/(['"])\.\/([\w.]+)\.js\1/g, (_, q, name) =>
        JSON.stringify(
          pathToFileURL(
            local(
              name === 'utilities'
                ? 'core/styling/src/utilities'
                : ref.slice(0, ref.lastIndexOf('/') + 1) + name,
            ),
          ).href,
        ),
      )
      .replaceAll(
        '@molecule/app-ui-tailwind',
        pathToFileURL(local('bonds/ui/tailwind/src/classMap')).href,
      )
    if (ref === 'core/styling/src/utilities') {
      js =
        js.replace('export const cva', 'const originalCVA') +
        '\nexport const cva=(base,config)=>Object.assign(originalCVA(base,config),{recipe:{base,...config}})\n'
    }
    await writeFile(local(ref), js)
  }
  const load = (ref) => import(pathToFileURL(local('bonds/ui/' + ref)).href)
  const { classMap: web } = await load('tailwind/src/classMap')
  const { classMap: device } = await load('nativewind/src/classMap')
  const layouts = await load('tailwind/src/layout')
  const components = await load('tailwind/src/components')
  const specs = await load('tailwind/src/primitiveSpecs')
  const { checkMarkPaths } = await load('tailwind/src/tokens.generated')
  const strings = (map) =>
    Object.fromEntries(Object.entries(map).filter(([, v]) => typeof v === 'string'))
  const recipes = Object.fromEntries(
    Object.entries({ ...components, ...layouts })
      .filter(([, v]) => v?.recipe)
      .map(([name, { recipe: r }]) => [
        name,
        {
          base: r.base,
          variants: Object.entries(r.variants ?? {}).map(([name, choices]) => ({ name, choices })),
          defaults: Object.fromEntries(
            Object.entries(r.defaultVariants ?? {}).map(([k, v]) => [k, String(v)]),
          ),
          compounds: r.compoundVariants ?? [],
        },
      ]),
  )
  const methods = Object.entries(web)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
  const data = {
    web: strings(web),
    device: strings(device),
    methods,
    recipes,
    ramps: layouts.gridResponsiveCols,
    marks: checkMarkPaths,
    primitives: specs.PRIMITIVE_SPECS,
    conditions: specs.CONDITION_VALUES,
    spacing: specs.SPACING_STEP_NAMES,
    fixed: Object.fromEntries(
      ['tooltip', 'progress', 'progressBar', 'skeleton'].map((k) => [k, web[k]()]),
    ),
    fractions: specs.FRACTION_NAMES,
  }

  // Keep upstream-generated fixtures in the test target only. Every method runs
  // with its upstream domain samples plus the explicit component scenarios.
  const { sampleCalls } = await load('tailwind/src/primitives')
  const vectors = []
  const record = (name, args) => {
    const expected = web[name](...args)
    const native = device[name](...args)
    if (typeof expected !== 'string' || typeof native !== 'string')
      throw new Error('Expected a style: ' + name)
    vectors.push(native === expected ? [name, args, expected] : [name, args, expected, native])
  }
  for (const name of methods) {
    if (Object.hasOwn(data.primitives, name)) {
      for (const args of sampleCalls(data.primitives[name])) record(name, args)
      continue
    }
    if (['cn', 'checkFieldMark', 'when'].includes(name)) continue
    const extra = {
      button: [
        [{ variant: 'outline', color: 'error', size: 'icon', fullWidth: true }],
        [{ variant: 'ghost', size: 'xs' }],
      ],
      input: [[{ align: 'left', error: true, size: 'xl' }]],
      checkbox: [[{ error: true }]],
      radio: [[{ error: true }]],
      switchBase: [[{ color: 'success', size: 'sm' }]],
      label: [[{ required: true }]],
      card: [[{ variant: 'elevated' }]],
      badge: [[{ variant: 'success' }]],
      alert: [[{ variant: 'warning' }]],
      pagination: [[{ active: true, size: 'xs' }]],
      tabsList: [[{ size: 'sm', variant: 'line' }]],
      modal: [[{ size: 'full' }]],
      toastContainer: [[{ position: 'top' }]],
      progressHeight: [['sm']],
      progressColor: [['error']],
      cardPadding: [['xl']],
      radioGroupLayout: [['horizontal']],
      flex: [[{ direction: 'col', gap: 3.5 }]],
      grid: [[{ cols: 4, gap: 2 }], [{ cols: 5, responsive: false, gap: 'lg' }]],
      spacer: [[{ size: 'xs', horizontal: true }]],
      accentCard: [[{ tone: 'success' }]],
      enter: [[{ side: 'bottom', opacity: 0, scale: 95 }]],
      exit: [[{ side: 'right', opacity: 5 }]],
    }
    const required = {
      textTone: [['success']],
      bgTone: [['primary', { subtle: true }], ['info']],
      borderTone: [['error']],
      sp: [
        ['mx', -2],
        ['pb', { safeArea: 'bottom' }],
        ['pt', { px: 6 }],
      ],
      stack: [[4]],
      hiddenBelow: [['sm']],
      hiddenFrom: [['xl']],
      appStyle: [['brand']],
    }
    for (const args of required[name] ?? [[], ...(extra[name] ?? [])]) record(name, args)
  }
  for (const name of methods)
    if (!['cn', 'checkFieldMark', 'when'].includes(name) && !vectors.some(([k]) => k === name))
      throw new Error('Missing contract vector for ' + name)
  const emit = async (path, name, lines) => {
    const dest = join(root, path)
    const content = [
      '// Generated by scripts/sync-class-map.mjs from packages/app/bonds/ui.',
      'enum ' + name + ' {',
      '  static let json = ##"""',
      ...lines.map((line) => '    ' + line),
      '    """##',
      '}',
      '',
    ].join('\n')
    if (process.argv.includes('--check')) {
      if ((await readFile(dest, 'utf8')) !== content)
        throw new Error('Stale class-map data: ' + path)
    } else {
      const next = dest + '.' + process.pid + '.tmp'
      await writeFile(next, content)
      await rename(next, dest)
    }
  }
  await emit(
    'Sources/MoleculeUI/ClassCatalogData.swift',
    'ClassCatalogData',
    JSON.stringify(data, null, 2).split('\n'),
  )
  await emit('Tests/MoleculeTests/ClassCatalogVectors.swift', 'ClassCatalogVectors', [
    '[',
    ...vectors.map((row, i) => JSON.stringify(row) + (i + 1 < vectors.length ? ',' : '')),
    ']',
  ])
  console.log(
    'Synced ' +
      Object.keys(data.web).length +
      ' tokens, ' +
      methods.length +
      ' resolvers and ' +
      vectors.length +
      ' class map contract vectors',
  )
} finally {
  await rm(temp, { recursive: true, force: true })
}
