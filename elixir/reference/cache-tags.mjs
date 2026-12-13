const [name, keyPrefix, step] = process.argv.slice(2)
const { createProvider } = await import('@molecule/api-cache-' + name)
const client = createProvider({
  host: '127.0.0.1',
  port: name === 'redis' ? 6379 : 11211,
  keyPrefix,
})
try {
  await client.ping()
  const read = async () =>
    Object.fromEntries(await client.getMany(['a', 'b', 'c', 'd', 'e', 'none']))
  const before = await read()
  if (step === 'tags') {
    await client.invalidateTag('old')
    const after = await read()
    await client.setMany(
      [
        ['c', 42],
        ['d', null],
      ],
      { tags: ['shared', 'other'], ttl: 60 },
    )
    await client.set('d', false, { tags: ['safe'] })
    console.log(JSON.stringify({ before, after }))
  } else {
    await client.clear()
    console.log(JSON.stringify({ before, after: await read() }))
  }
} finally {
  await client.close()
}
