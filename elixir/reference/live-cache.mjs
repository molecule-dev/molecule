const [name, key] = process.argv.slice(2)
const { createProvider } = await import('@molecule/api-cache-' + name)
const client = createProvider({ host: '127.0.0.1', port: name === 'redis' ? 6379 : 11211 })
try {
  const result = await client.get(key)
  await client.set(key, { from: 'npm', value: false }, { ttl: 60 })
  console.log(JSON.stringify(result))
} finally {
  await client.close()
}
