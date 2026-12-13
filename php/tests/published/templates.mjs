import { createProvider } from '@molecule/api-templating-handlebars'
const data = {
  name: 'Sam <&>"\x27' + String.fromCharCode(96) + '=',
  active: true,
  items: [{ label: 'one' }, { label: 'two' }],
  user: { name: 'Alex' },
}
const provider = createProvider({
  helpers: { upper: (value) => value.toUpperCase() },
  partials: { footer: 'Bye {{user.name}}' },
})
const runs = []
for (const [source, options] of [
  ['{{name}} | {{{name}}}'],
  ['{{name}}', { escape: false }],
  ['{{#if active}}{{upper user.name}}{{else}}Off{{/if}}'],
  ['{{#each items}}{{@index}}. {{label}} {{/each}}'],
  ['{{#with user}}{{name}}{{/with}}'],
  ['{{> footer}}'],
  ['{{> footer}}', { partials: { footer: 'Welcome {{user.name}}' } }],
  ['{{> footer}}'],
  ['{{upper user.name}}', { helpers: { upper: (value) => value.toLowerCase() } }],
  ['{{upper user.name}}'],
  ['{{missing}} {{! comment }}{{#unless missing}}yes{{/unless}}'],
]) {
  runs.push({
    source,
    options: options?.helpers ? { lower: true } : options,
    result: await provider.render(source, data, options),
  })
}
provider.registerHelper('twice', (v) => v + v)
provider.registerPartial('custom', '{{twice user.name}}')
const compiled = []
for (const source of ['{{> custom}} {{name}}', '{{#if active}}{{user.name}}{{/if}}']) {
  const template = await provider.compile(source)
  compiled.push({
    id: template.id,
    source: template.source,
    result: await provider.renderCompiled(template, data),
    again: await provider.renderCompiled(template, {
      ...data,
      active: false,
      user: { name: 'Bee' },
    }),
  })
}
console.log(JSON.stringify({ data, runs, compiled }))
