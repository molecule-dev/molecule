import { assertDeployable } from '@molecule/api-model-hosting'
import * as inbound from '@molecule/api-emails-inbound'
const spec = {
  name: 'demo',
  image: 'registry/app',
  port: 8080,
  healthPath: '/ok',
  scaling: { minInstances: 0, maxInstances: 2, idleTimeoutSeconds: 100 },
  access: 'private',
  accelerator: { kind: 'cpu' },
}
const rows = []
for (const scaleToZero of [true, false])
  for (const platformAuth of [true, false])
    for (const accelerators of [['cpu'], ['a100'], ['cpu', 'gpu']]) {
      const caps = { scaleToZero, platformAuth, accelerators, idleTimeoutRange: [10, 3600] }
      for (const changes of [
        {},
        ...['A', 'a', 'a-', 'a_1', 'demo2', 'b'.repeat(50), 'c'.repeat(51)].map((name) => ({
          name,
        })),
        { image: '  ' },
        ...[0, -1, 65536, 65535, 0.5].map((port) => ({ port })),
        { healthPath: 'test' },
        ...[
          { minInstances: -1 },
          { maxInstances: 0 },
          { minInstances: 5 },
          { minInstances: 1 },
          { idleTimeoutSeconds: 9 },
          { idleTimeoutSeconds: 10 },
          { idleTimeoutSeconds: 3601 },
        ].map((s) => ({ scaling: { ...spec.scaling, ...s } })),
        { access: 'public' },
        { serverEnforcesAuth: true },
        { accelerator: { kind: 'gpu' } },
        { accelerator: { kind: 'gpu', minVramGb: 24 } },
      ]) {
        const input = { ...spec, ...changes }
        let error = null
        try {
          assertDeployable(input, caps, 'fixture')
        } catch (e) {
          error = e.message
        }
        rows.push({ input, caps, error })
      }
    }
const trace = []
const headers = { signature: ['first', 'second'] },
  email = { from: 'test@example.org' },
  reply = { text: 'hello' }
async function read(fn) {
  try {
    return await fn()
  } catch (e) {
    return e.message
  }
}
for (const setting of ['missing', 'no-reply', false, true]) {
  if (setting !== 'missing')
    inbound.setProvider({
      parseWebhookPayload: async (h, b) => ({ headers: h, body: b }),
      verifySignature: async (h, b) => h.signature[0] === b,
      supportsReply: () => setting === true,
      ...(typeof setting === 'boolean'
        ? { replyTo: async (a, b) => ({ email: a, reply: b }) }
        : {}),
    })
  trace.push([
    inbound.hasProvider(),
    await read(() => inbound.parseWebhookPayload(headers, email)),
    await read(() => inbound.verifySignature(headers, 'first')),
    await read(() => inbound.verifySignature(headers, 'other')),
    await read(() => inbound.supportsReply()),
    await read(() => inbound.replyTo(email, reply)),
  ])
}
console.log(JSON.stringify({ rows, trace, headers, email, reply }))
