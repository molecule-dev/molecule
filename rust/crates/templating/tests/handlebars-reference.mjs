import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]).href)
const data = { title: '<>&"\'`=/', items: ['a', 'b'], selected: 'row' }
const source = '{{> row}} {{#each items}}{{this}}{{#unless @last}},{{/unless}}{{/each}}'
const dynamic = '{{> (lookup this "selected")}}'
const row = '{{label title}}/{{title}}'
const provider = createProvider({
  escape: false,
  helpers: { label: (title) => `rust-${title}` },
  partials: { row },
})
const compiled = await provider.compile(source)
const fallback = await provider.render(source, data)
const escaped = await provider.render(source, data, {
  escape: true,
  helpers: { label: () => 'temporary&' },
  partials: { row },
})
const compiledBeforeUpdate = await provider.renderCompiled(compiled, data)
const dynamicCompiled = await provider.compile(dynamic)
const dynamicBeforeUpdate = await provider.renderCompiled(dynamicCompiled, data)
const dynamicOverride = await provider.render(dynamic, data, { partials: { row: 'per render' } })
provider.registerPartial('row', 'replacement {{title}}')
process.stdout.write(
  JSON.stringify({
    default: fallback,
    escaped,
    compiledBeforeUpdate,
    compiledAfterUpdate: await provider.renderCompiled(compiled, data),
    compiledSource: compiled.source,
    compiledIdsUnique: compiled.id !== (await provider.compile(source)).id,
    dynamicBeforeUpdate,
    dynamicOverride,
    dynamicAfterUpdate: await provider.renderCompiled(dynamicCompiled, data),
  }),
)
