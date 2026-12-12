import {
  createPostgresLockFactory,
  createProvider,
} from '@molecule/api-instance-leadership-postgresql'
const lockId = Number(process.argv[2])
const createSession = createPostgresLockFactory({
  lockId,
  connectionString: 'postgres://postgres:postgres@127.0.0.1:5432/postgres',
})
const lock = await createSession()
const acquired = await lock.tryLock()
await lock.release()
const provider = createProvider({ createSession, lockId, retryMs: 50 })
const result = { acquired, before: provider.state() }
if (acquired) {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no leadership')), 3000)
    provider.acquire({
      onAcquired() {
        clearTimeout(timer)
        resolve()
      },
    })
  })
  result.during = provider.state()
}
await provider.release()
result.after = provider.state()
console.log('RESULT' + JSON.stringify(result))
