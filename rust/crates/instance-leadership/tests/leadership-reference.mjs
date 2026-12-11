import assert from 'node:assert/strict'
import { Console } from 'node:console'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

// Leave stdout available for the handoff protocol with the Rust fixture.
globalThis.console = new Console(process.stderr)

const entry = pathToFileURL(process.argv[2])
const { createPostgresLockFactory, createProvider } = await import(entry.href)
const { Client } = createRequire(entry)('pg')
const lockId = Number(process.argv[3])
const applicationName = process.argv[4]
const connectionString = process.env.DATABASE_URL
assert.ok(Number.isSafeInteger(lockId))
assert.ok(applicationName.startsWith('rust-'))
assert.ok(new URL(connectionString).pathname.startsWith('/rust-'))
let connects = 0
const open = createPostgresLockFactory({
  lockId,
  connectionString,
  ssl: false,
  async connect(resolved, ssl) {
    assert.ok(resolved === connectionString)
    assert.equal(ssl, false)
    connects++
    const client = new Client({
      connectionString: resolved,
      ssl,
      application_name: applicationName,
    })
    await client.connect()
    return client
  },
})
assert.equal(connects, 0)
const input = createInterface({ input: process.stdin })
let announcedFollower = false
const provider = createProvider({
  async createSession() {
    const session = await open()
    return {
      async tryLock() {
        const acquired = await session.tryLock()
        if (!acquired && !announcedFollower) {
          announcedFollower = true
          assert.equal(provider.state(), 'follower')
          process.stdout.write('follower\n')
        }
        return acquired
      },
      onLost: session.onLost.bind(session),
      release: session.release.bind(session),
    }
  },
  retryMs: 50,
})

try {
  provider.acquire({
    onAcquired() {
      assert.ok(announcedFollower)
      assert.equal(provider.state(), 'leader')
      process.stdout.write('leader\n')
    },
    onLost() {
      assert.equal(provider.state(), 'follower')
      process.stdout.write('lost\n')
    },
  })
  const [command] = await once(input, 'line')
  assert.equal(command, 'release')
} finally {
  await provider.release()
  input.close()
  process.stdin.pause()
}
assert.equal(provider.state(), 'stopped')
assert.equal(connects, 2)
process.stdout.write('stopped\n')
