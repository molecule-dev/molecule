import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'
const posthog = []
const mixpanel = []
globalThis.posthogCalls = posthog
globalThis.mixpanelCalls = mixpanel
const modules = {
  'posthog-node': `
 export class PostHog{
 constructor(key,options){globalThis.posthogCalls.push(['init',key,options])}
 identify(user){globalThis.posthogCalls.push(['identify',user])}
 capture(event){globalThis.posthogCalls.push(['capture',event])}
 groupIdentify(group){globalThis.posthogCalls.push(['group',group])}
 async flush(){globalThis.posthogCalls.push(['flush'])}
 }`,
  mixpanel: `
 const save=method=>(...args)=>{const done=args.pop();globalThis.mixpanelCalls.push([method,...args]);done()}
 export default {init(token,options){globalThis.mixpanelCalls.push(['init',token,options]);return {people:{set:save('identify')},groups:{set:save('group')},track:save('track')}}}
 `,
}
registerHooks({
  resolve(specifier, context, next) {
    if (Object.hasOwn(modules, specifier))
      return {
        url: 'data:text/javascript,' + encodeURIComponent(modules[specifier]),
        shortCircuit: true,
      }
    return next(specifier, context)
  },
})
const ph = await import('@molecule/api-analytics-posthog')
const mp = await import('@molecule/api-analytics-mixpanel')
const options = { groupType: 'team', host: 'local.invalid' }
const disabled = mp.createProvider({ token: '' })
await disabled.track({ name: 'no' })
assert.equal(mixpanel.length, 0)
for (const provider of [
  mp.createProvider({ ...options, token: 'fixture' }),
  ph.createProvider({ ...options, apiKey: 'fixture' }),
]) {
  await provider.identify({
    userId: 'abc',
    name: 'Alice',
    email: 'a@example.invalid',
    traits: { tier: 1 },
  })
  await provider.track({
    name: 'test',
    timestamp: new Date(1234567890123),
    anonymousId: 'anon',
    properties: { x: true },
  })
  await provider.track({
    name: 'test2',
    userId: 'abc',
    anonymousId: 'ignore',
    properties: { x: false },
  })
  await provider.track({ name: 'empty' })
  await provider.page({
    name: 'home',
    category: 'test',
    url: 'https://example.invalid/',
    path: '/',
    referrer: 'source',
    anonymousId: 'anon',
    properties: { page_name: 'custom' },
  })
  await provider.group('org', { plan: 'free' })
  await provider.group('none')
  await provider.reset?.()
  await provider.flush()
}
console.log(JSON.stringify({ posthog, mixpanel }))
