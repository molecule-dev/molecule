import { registerHooks } from 'node:module'
import { strict as assert } from 'node:assert'
const sdk = {
  twilio: `export default function fake(){
 function messages(id){return {fetch:async()=>({sid:id,status:id})}}
 messages.create=async p=>{
 globalThis.sent.push(p)
 return {sid:'generated',status:p.body,to:p.to}
 }
 return {messages}
 }`,
  '@vonage/server-sdk': `export class Vonage{
 sms={send:async p=>{globalThis.sent.push(p);return {messages:[{status:p.text==='ok'?'0':'4','message-id':'generated',to:p.to}]}}}
 }`,
}
registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(sdk, specifier))
      return {
        url: 'data:text/javascript,' + encodeURIComponent(sdk[specifier]),
        shortCircuit: true,
      }
    return next(specifier, context)
  },
})
globalThis.sent = []
const results = {}
async function attempt(fn) {
  try {
    return await fn()
  } catch (e) {
    return e.message
  }
}
for (const name of ['twilio', 'vonage']) {
  const { createProvider } = await import('@molecule/api-sms-' + name)
  const make = (key = '', secret = '', from = '') =>
    createProvider({
      accountSid: key,
      apiKey: key,
      authToken: secret,
      apiSecret: secret,
      defaultFrom: from,
    })
  const rows = (results[name] = [])
  for (const config of [[], ['test'], ['test', 'secret']])
    rows.push(await attempt(() => make(...config).send('destination', 'text')))
  const client = make('test', 'secret', 'origin')
  const options = {
    scheduledAt: new Date('2030-01-02T03:04:05.000Z'),
    callbackUrl: 'https://example.invalid/status',
    from: 'override',
  }
  rows.push(await attempt(() => client.send('destination', 'scheduled', options)))
  const messages =
    name === 'twilio'
      ? [
          'queued',
          'accepted',
          'scheduled',
          'sending',
          'sent',
          'delivered',
          'read',
          'failed',
          'undelivered',
          'canceled',
          'unknown',
        ]
      : ['ok', 'rejected']
  rows.push(
    await client.sendBulk(
      messages.map((message) => ({
        to: 'destination',
        message,
        options: { callbackUrl: options.callbackUrl },
      })),
    ),
  )
  for (const message of messages) rows.push(await attempt(() => client.getStatus(message)))
  assert.equal(sent.length, messages.length + (name === 'twilio' ? 1 : 0))
  rows.push(
    sent.map((m) => [
      m.to,
      m.from,
      m.body ?? m.text,
      m.statusCallback ?? m.callback,
      m.scheduleType ?? null,
      m.sendAt?.getTime() ?? null,
      m.statusReportReq ?? null,
    ]),
  )
  sent.length = 0
}
console.log(JSON.stringify(results))
