import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const [, , module, ffmpeg, input, output] = process.argv
const { buildFfmpegArgs } = await import(pathToFileURL(module).href)
const { session, options } = JSON.parse(await readFile(input, 'utf8'))
const { args } = buildFfmpegArgs(session, options, output)
await promisify(execFile)(ffmpeg, args, { timeout: 15000 })
