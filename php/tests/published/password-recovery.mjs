import { createSimpleI18nProvider, setProvider } from '@molecule/api-i18n'
import { en } from '@molecule/api-locales-user'
import { handlers, resource } from '@molecule/api-resource-user'
const i18n = createSimpleI18nProvider()
i18n.addTranslations('en', en)
setProvider(i18n)
const cases = []
for (const [handler, path, bodies] of [
  ['logIn', '/log-in', [{ credentials: { email: 'a@example.test', password: 'fake' } }]],
  ['forgotPassword', '/forgot-password', [{}, { email: 'absent@example.test' }]],
  [
    'resetPassword',
    '/reset-password',
    [
      {},
      { token: 1 },
      { token: 'invalid' },
      { token: 'invalid', password: 'short' },
      { token: 'invalid', password: 'a'.repeat(1025) },
    ],
  ],
]) {
  for (const body of bodies)
    cases.push({ path, input: body, ...(await handlers[handler](resource)({ body })) })
}
console.log(JSON.stringify(cases))
