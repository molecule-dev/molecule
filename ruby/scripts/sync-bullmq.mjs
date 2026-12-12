/** Package BullMQ's Redis-side scripts and license for native Ruby clients. */
import * as scripts from 'bullmq/dist/cjs/scripts/index.js'
import { readFile, writeFile } from 'node:fs/promises'
import { format } from 'prettier'

const names = [
  'addStandardJob',
  'addDelayedJob',
  'moveToActive',
  'moveToFinished',
  'moveToDelayed',
  'extendLock',
  'moveStalledJobsToWait',
  'removeJob',
  'getJobs',
  'pause',
  'obliterate',
  'drain',
]
const license = await readFile(new URL('../node_modules/bullmq/LICENSE', import.meta.url), 'utf8')
const source = {
  license,
  scripts: Object.fromEntries(names.map((name) => [name, scripts[name].content])),
}
const content = await format(JSON.stringify(source), { parser: 'json', printWidth: 100 })
const target = new URL('../data/bullmq.json', import.meta.url)
if (process.argv.includes('--check')) {
  if ((await readFile(target, 'utf8')) !== content)
    throw new Error('Refresh BullMQ scripts with node scripts/sync-bullmq.mjs')
} else await writeFile(target, content)
