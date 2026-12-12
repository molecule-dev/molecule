import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { createInterface } from 'node:readline'

const require = createRequire(resolve('package.json'))
if (process.argv[2] === 'install') {
  const cli = resolve(dirname(require.resolve('playwright/package.json')), 'cli.js')
  const result = spawnSync(process.execPath, [cli, 'install', ...process.argv.slice(3)], {
    stdio: 'inherit',
    timeout: 240000,
  })
  if (result.error) throw result.error
  process.exit(result.status ?? 1)
}
const { chromium, firefox, webkit } = require('playwright')
const engines = { chromium, firefox, webkit }
const lines = createInterface({ input: process.stdin })
let browser,
  context,
  page,
  defaultTimeout = 30000
const send = (event) => process.stdout.write(JSON.stringify({ ...event, url: page?.url() }) + '\n')
async function close() {
  try {
    await page?.close()
  } finally {
    try {
      await context?.close()
    } finally {
      await browser?.close()
    }
  }
}
async function request(args) {
  switch (args.method) {
    case 'connect': {
      if (!Object.hasOwn(engines, args.browser)) throw new Error('Unsupported browser')
      try {
        browser = await engines[args.browser].launch({
          headless: args.headless,
          ...args.launchOptions,
        })
      } catch (error) {
        throw new Error(error.message + '\nInstall with npx playwright install ' + args.browser, {
          cause: error,
        })
      }
      context = await browser.newContext({ baseURL: args.baseURL, viewport: args.viewport })
      if (args.timeout != null) {
        defaultTimeout = args.timeout
        context.setDefaultTimeout(args.timeout)
      }
      if (args.navigationTimeout != null)
        context.setDefaultNavigationTimeout(args.navigationTimeout)
      page = await context.newPage()
      page.on('console', (message) =>
        send({
          event: 'console',
          payload: { type: message.type(), text: message.text(), ...message.location() },
        }),
      )
      page.on('pageerror', (error) =>
        send({ event: 'pageerror', payload: { message: error.message, stack: error.stack } }),
      )
      page.on('close', () => send({ event: 'close', payload: {} }))
      return
    }
    case 'evaluate': {
      const ms = args.timeout ?? defaultTimeout
      let timer
      const task =
        args.arg == null
          ? page.evaluate(args.source)
          : page.evaluate('(' + args.source + ')(' + JSON.stringify(args.arg) + ')')
      if (!ms) return task
      try {
        return await Promise.race([
          task,
          new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(Object.assign(new Error('Evaluation timed out'), { name: 'TimeoutError' })),
              ms,
            )
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    case 'navigate': {
      const options = { timeout: args.timeout ?? undefined }
      switch (args.kind) {
        case 'goto':
          await page.goto(args.url, options)
          break
        case 'reload':
          await page.reload(options)
          break
        case 'back':
          await page.goBack(options)
          break
        case 'forward':
          await page.goForward(options)
          break
        default:
          throw new Error('Unknown navigation')
      }
      return
    }
    case 'viewport':
      await page.setViewportSize({ width: args.width, height: args.height })
      return page.viewportSize()
    case 'click':
      await page.locator(args.selector).click()
      return
    case 'fill':
      await page.locator(args.selector).fill(args.text)
      return
    case 'close':
      await close()
      return
    default:
      throw new Error('Unknown action')
  }
}
const tasks = new Set()
for await (const line of lines) {
  const args = JSON.parse(line)
  const task = request(args).then(
    (value) => send({ id: args.id, value }),
    (error) => send({ id: args.id, name: error.name, error: error.message }),
  )
  tasks.add(task)
  task.finally(() => tasks.delete(task))
}
await close()
await Promise.allSettled(tasks)
