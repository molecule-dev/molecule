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
console.log(JSON.stringify(rows))
