import assert from 'node:assert/strict'
import { Console } from 'node:console'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

// Leave stdout available for the handoff protocol with the Rust fixture.
globalThis.console = new Console(process.stderr)

const { createPostgresLockFactory, createProvider } = await import(
  pathToFileURL(process.argv[2]).href
)
const lockId = Number(process.argv[3])
const connectionString = process.env.DATABASE_URL
assert.ok(Number.isSafeInteger(lockId))
assert.ok(new URL(connectionString).pathname.startsWith('/rust-'))
const open = createPostgresLockFactory({ lockId, connectionString })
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
  })
  const [command] = await once(input, 'line')
  assert.equal(command, 'release')
} finally {
  await provider.release()
  input.close()
  process.stdin.pause()
}
assert.equal(provider.state(), 'stopped')
process.stdout.write('stopped\n')
