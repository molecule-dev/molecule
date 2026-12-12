import * as auth from '@molecule/api-external-auth'
import * as two from '@molecule/api-two-factor'
import * as targets from '@molecule/api-deploy-target'
import * as mail from '@molecule/api-emails'
async function missing(fn) {
  try {
    await fn()
  } catch (error) {
    return error.message
  }
  throw new Error('Expected unconfigured provider')
}
const errors = await Promise.all([
  missing(auth.getProvider),
  missing(() => auth.verifyUserToken('none')),
  missing(two.getProvider),
  missing(mail.getTransport),
  missing(() => targets.requireProvider('absent')),
])
const status = () => [
  auth.hasProvider(),
  two.hasProvider(),
  mail.hasTransport(),
  targets.hasProvider('docs'),
]
const before = status()
auth.setProvider({
  verifyUserToken: async (token) =>
    token === 'valid' ? { userId: 'abc', email: 'test@example.invalid' } : null,
})
two.setProvider({
  generateSecret: () => 'sample',
  getUrls: async (params) => ({ keyUrl: params.username, QRImageUrl: params.service }),
  verify: async (params) => ({
    valid: params.token === '123456',
    timeStep: params.afterTimeStep + 1,
  }),
})
mail.setTransport({
  sendMail: async (message) => ({
    accepted: [message.to],
    rejected: [],
    messageId: message.subject,
  }),
})
targets.setProvider('docs', { name: 'first' })
targets.setProvider('api', { name: 'second' })
targets.setProvider('docs', { name: 'latest' })
const params = { username: 'reader', service: 'test', secret: two.generateSecret() }
const verify = { secret: params.secret, token: '123456', afterTimeStep: 8, epochTolerance: [1, 2] }
const message = {
  from: 'a@example.invalid',
  to: 'b@example.invalid',
  subject: 'subject',
  text: 'hello',
}
console.log(
  JSON.stringify({
    errors,
    before,
    after: status(),
    user: await auth.verifyUserToken('valid'),
    invalid: await auth.verifyUserToken('invalid'),
    params,
    verify,
    urls: await two.getUrls(params),
    result: await two.verify(verify),
    message,
    sent: await mail.sendMail(message),
    names: [...targets.listProviders().keys()],
    selected: targets.requireProvider('docs').name,
    absent: targets.getProvider('absent'),
  }),
)
