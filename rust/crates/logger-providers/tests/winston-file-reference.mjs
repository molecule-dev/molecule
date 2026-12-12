import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const [modulePath, directory] = process.argv.slice(2)
const { createLogger } = await import(pathToFileURL(modulePath))
const logger = createLogger({
  transports: [
    {
      type: 'file',
      options: { filename: join(directory, 'rust.log'), maxsize: 512, maxFiles: 3, tailable: true },
    },
  ],
})
logger.info('rust-new-record')

const files = ['rust.log', 'rust1.log', 'rust2.log']
// Winston's write callback can finish before its files have been flushed.
for (let attempt = 0; attempt < 100; attempt++) {
  const contents = await Promise.all(
    files.map((name) => readFile(join(directory, name), 'utf8').catch(() => '')),
  )
  if (contents[0].includes('rust-new-record')) {
    process.stdout.write(
      JSON.stringify(
        contents.map((file) =>
          file
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line).message),
        ),
      ),
    )
    break
  }
  await setTimeout(20)
}
