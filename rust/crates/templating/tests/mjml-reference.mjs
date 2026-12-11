import { pathToFileURL } from 'node:url'

const [modulePath, fixture] = process.argv.slice(2)
const { createProvider } = await import(pathToFileURL(modulePath))
const { source, warned, data, markers } = JSON.parse(fixture)
const provider = createProvider({
  validationLevel: 'strict',
  helpers: { badge: () => 'rust-shared' },
  partials: { notice: '{{badge}} {{recipient}}' },
})
const project = (html) => markers.map((marker) => html.includes(marker))
const render = (options) => provider.render(source, data, options).then(project)
const baseline = await render()
const local = await render({
  escape: false,
  helpers: { badge: () => 'rust-local' },
  partials: { notice: '{{badge}} {{recipient}}' },
})
const compiled = await provider.compile(warned)
const compiledOutput = await provider.renderCompiled(compiled, data)
let rejected = false
try {
  await provider.render(warned, data)
} catch {
  rejected = true
}
process.stdout.write(
  JSON.stringify({
    baseline,
    local,
    afterLocal: await render(),
    compiled: project(compiledOutput),
    compiledId: compiled.id.startsWith('mjml-'),
    rejected,
  }),
)
