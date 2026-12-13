export async function decode(body) {
  if (!body) return null
  if (typeof body === 'string') return JSON.parse(body)
  body = await new Request('https://example.test', { method: 'POST', body }).formData()
  const fields = []
  for (const [key, value] of body) {
    if (typeof value === 'string') fields.push([key, value])
    else
      fields.push([
        key,
        value.name,
        value.type,
        Array.from(new Uint8Array(await value.arrayBuffer())),
      ])
  }
  return fields
}
