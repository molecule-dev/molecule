import * as templating from '@molecule/api-templating'
import { createProvider } from '@molecule/api-templating-handlebars'

const rows = []
for (const escape of [true, false]) {
  const p = createProvider({
    escape,
    helpers: { upper: (s) => s.toUpperCase() },
    partials: { name: '<i>{{name}}</i>' },
  })
  p.registerHelper('decorate', (s, prefix) => prefix + s + prefix)
  p.registerPartial('header', '{{> name}}({{count}})')
  const data = {
    name: 'É <a>&"\'=`',
    count: 3,
    items: [{ name: 'first' }, { name: 'second' }],
    empty: [],
    on: true,
    user: { name: 'User' },
  }
  for (const source of [
    '{{name}}',
    '{{{name}}}',
    '{{> header}}',
    '{{> name}}',
    '{{upper name}}',
    '{{decorate name "!"}}',
    '{{#if on}}yes{{else}}no{{/if}}',
    '{{#unless empty}}none{{/unless}}',
    '{{#each items}}{{@index}}:{{name}};{{/each}}',
    '{{#with user}}{{name}}{{/with}}',
    '{{missing}}',
    '{{user.name}}',
    '{{! hidden }}{{count}}',
    '{{#each empty}}yes{{else}}no{{/each}}',
  ]) {
    const compiled = await p.compile(source)
    const results = []
    for (const option of [undefined, true, false])
      for (const local of [false, true]) {
        const options = local
          ? { helpers: { upper: (s) => s.toLowerCase() }, partials: { name: 'local {{name}}' } }
          : {}
        results.push(await p.render(source, data, { ...options, escape: option }))
      }
    rows.push({
      escape,
      data,
      source,
      id: compiled.id,
      compiled: await p.renderCompiled(compiled, data),
      results,
      again: await p.render(source, data),
    })
  }
}

// Helpers and partials registered / overwritten AFTER compile()
const afterCompile = {}
{
  const p = createProvider()
  const helperTpl = await p.compile('{{greet name}}')
  p.registerHelper('greet', (s) => 'Hi ' + s)
  const firstHelper = await p.renderCompiled(helperTpl, { name: 'Ada' })
  p.registerHelper('greet', (s) => 'Bye ' + s)
  const secondHelper = await p.renderCompiled(helperTpl, { name: 'Ada' })

  const partialTpl = await p.compile('{{> badge}}')
  p.registerPartial('badge', '[{{name}}]')
  const firstPartial = await p.renderCompiled(partialTpl, { name: 'Ada' })
  p.registerPartial('badge', '({{name}})')
  const secondPartial = await p.renderCompiled(partialTpl, { name: 'Ada' })

  afterCompile.firstHelper = firstHelper
  afterCompile.secondHelper = secondHelper
  afterCompile.firstPartial = firstPartial
  afterCompile.secondPartial = secondPartial
}

// Reusing CompiledTemplate across multiple data objects
const reuseInputs = [
  { name: 'Ada', count: 1 },
  { name: 'Linus', count: 2 },
  { name: '<Bob>', count: 3 },
]
const reuseOutputs = []
{
  const p = createProvider()
  const compiled = await p.compile('Hello {{name}} #{{count}}')
  for (const input of reuseInputs) {
    reuseOutputs.push(await p.renderCompiled(compiled, input))
  }
}

// Missing partial & syntax errors
const errors = {}
{
  const p = createProvider()
  for (const [label, tpl] of [
    ['missingPartial', '{{> nope}}'],
    ['syntax', '{{#if x}}unclosed'],
  ]) {
    let renderThrows = false
    let compileThrows = false
    let renderCompiledThrows = false
    try {
      await p.render(tpl, {})
    } catch {
      renderThrows = true
    }
    let compiled = null
    try {
      compiled = await p.compile(tpl)
    } catch {
      compileThrows = true
    }
    if (compiled) {
      try {
        await p.renderCompiled(compiled, {})
      } catch {
        renderCompiledThrows = true
      }
    }
    errors[label] = { tpl, renderThrows, compileThrows, renderCompiledThrows }
  }
}

// Partial context, ../ parent context, hash params, {{~name~}} whitespace control, helper args
const syntaxData = {
  name: 'Root',
  count: 4,
  on: true,
  user: { name: 'Child' },
  items: [{ name: 'a' }, { name: 'b' }],
}
const syntaxFeatures = []
{
  const p = createProvider({
    helpers: {
      sum: (a, b) => String(Number(a) + Number(b)),
      flag: (v) => (v ? 'YES' : 'NO'),
      ping: () => 'pong',
    },
    partials: {
      badge: '[{{name}}]',
      tagged: '{{label}}={{count}}',
    },
  })
  for (const source of [
    '{{> badge user}}',
    '{{#with user}}{{../name}}:{{name}}{{/with}}',
    '{{#each items}}{{../count}}-{{name}};{{/each}}',
    '{{> tagged label="VIP" count=5}}',
    '  {{~name~}}  ',
    'a {{~#if on~}} b {{~/if~}} c',
    '{{sum 2 3.5}}',
    '{{sum count 7}}',
    '{{flag true}}|{{flag false}}|{{flag on}}',
    '{{ping}}',
  ]) {
    syntaxFeatures.push({ source, output: await p.render(source, syntaxData) })
  }
}

// @molecule/api-templating facade wired to Handlebars provider
const facade = {}
{
  facade.hasBefore = templating.hasProvider()
  try {
    templating.getProvider()
    facade.missingError = null
  } catch (e) {
    facade.missingError = e.message
  }
  const p = createProvider()
  templating.setProvider(p)
  facade.hasAfter = templating.hasProvider()
  facade.sameProvider = templating.getProvider() === p
  templating.registerHelper('shout', (s) => String(s).toUpperCase() + '!')
  templating.registerPartial('tag', '[{{name}}]')
  facade.rendered = await templating.render('{{shout name}} {{> tag}}', { name: 'mol' })
  const compiled = await templating.compile('{{shout name}}')
  facade.compiledRendered = await templating.renderCompiled(compiled, { name: 'cs' })
}

console.log(
  JSON.stringify({
    rows,
    afterCompile,
    reuse: { inputs: reuseInputs, outputs: reuseOutputs },
    errors,
    syntaxData,
    syntaxFeatures,
    facade,
  }),
)
