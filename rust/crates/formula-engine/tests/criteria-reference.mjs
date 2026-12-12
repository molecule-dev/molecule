import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const [fixture] = process.argv.slice(2)
const entry = pathToFileURL(
  join(fixture, 'node_modules', '@molecule/api-formula-engine', 'dist/index.js'),
)
const { Sheet } = await import(entry)
const { cells, formulas } = JSON.parse(await text(process.stdin))
const sheet = new Sheet()
for (const [cell, value] of Object.entries(cells)) sheet.setValue(cell, value)
process.stdout.write(JSON.stringify(formulas.map((formula) => sheet.evaluateFormula(formula))))
