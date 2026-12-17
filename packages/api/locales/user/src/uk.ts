import type { UserTranslations } from './types.js'

/** User translations for Ukrainian. */
export const uk: UserTranslations = {
  'user.error.badRequest': 'Некоректний запит.',
  'user.error.notFound': 'Не знайдено.',
  'user.error.failedToCreateSession': 'Не вдалося створити сесію.',
  'user.error.usernameRequired': "Ім'я користувача є обов'язковим.",
  'user.error.passwordRequired': "Пароль є обов'язковим.",
  'user.error.emailInvalid': 'Електронна пошта недійсна.',
  'user.error.usernameUnavailable': "Ім'я користувача недоступне.",
  'user.error.emailAlreadyRegistered': 'Електронна пошта вже зареєстрована.',
  'user.error.failedToHashPassword': 'Не вдалося хешувати пароль.',
  'user.error.invalidCredentials': 'Недійсні облікові дані.',
  'user.error.invalidTwoFactorToken': 'Недійсний двофакторний токен.',
  'user.error.twoFactorVerificationUnavailable': 'Двофакторна верифікація недоступна.',
  'user.error.loginFailed': 'Вхід не вдався.',
  'user.notification.newLogin': 'Новий вхід',
  'user.notification.newLoginBody': 'Новий вхід з {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': "Ім'я користувача не може бути порожнім.",
  'user.error.usernameInvalid':
    'Імʼя користувача може містити лише літери, цифри, крапки, дефіси та підкреслення.',
  'user.error.bodyNestedUnderUser':
    'Цей запит вкладає свої поля в "user"; надішліть імʼя користувача, електронну пошту й пароль на верхньому рівні.',
  'user.error.failedToUpdateUser': 'Не вдалося оновити користувача.',
  'user.error.failedToDeleteUser': 'Не вдалося видалити користувача.',
  'user.error.failedToReadUser': 'Не вдалося прочитати користувача.',
  'user.error.emailRequired': "Електронна пошта є обов'язковою.",
  'user.email.passwordResetSubject': '{{appName}} - Скидання пароля',
  'user.email.passwordResetText': 'Ваш токен скидання пароля: {{token}}',
  'user.email.passwordResetLink': 'Скиньте пароль за адресою: {{url}}',
  'user.email.passwordResetHtml': '<p>Ваш токен скидання пароля: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Скинути пароль</a></p>',
  'user.error.failedToProcessPasswordReset': 'Не вдалося обробити скидання пароля.',
  'user.error.passwordResetUnavailable': 'Скидання пароля недоступне.',
  'user.error.newPasswordRequired': "Новий пароль є обов'язковим.",
  'user.error.currentPasswordRequired': "Поточний пароль є обов'язковим.",
  'user.error.currentPasswordIncorrect': 'Поточний пароль неправильний.',
  'user.error.failedToUpdatePassword': 'Не вдалося оновити пароль.',
  'user.error.planKeyRequired': "planKey є обов'язковим.",
  'user.error.invalidPlan': 'Недійсний план.',
  'user.error.failedToUpdateSubscription': 'Не вдалося оновити підписку.',
  'user.error.failedToUpdatePlan': 'Не вдалося оновити план.',
  'user.error.twoFactorNotAvailable': 'Двофакторна автентифікація недоступна.',
  'user.error.twoFactorRequiresPassword':
    'Двофакторна автентифікація увімкнена для цього облікового запису. Щоб продовжити, увійдіть за допомогою електронної пошти та пароля.',
  'user.error.tokenRequired': "Токен є обов'язковим.",
  'user.error.noPendingTwoFactorSetup':
    'Немає очікуваного двофакторного налаштування. Спершу викличте з дією "setup".',
  'user.error.invalidToken': 'Недійсний токен.',
  'user.error.twoFactorRequired': 'Потрібен двофакторний код.',
  'user.error.twoFactorNotEnabled': 'Двофакторна автентифікація не увімкнена.',
  'user.error.invalidAction': 'Недійсна дія. Використовуйте "setup", "enable" або "disable".',
  'user.error.twoFactorOperationFailed': 'Двофакторна операція не вдалася.',
  'user.error.oauthServerNotConfigured': 'OAuth-сервер "{{server}}" не налаштований.',
  'user.error.oauthVerificationFailed': 'Верифікація OAuth не вдалася.',
  'user.error.failedToCreateUser': 'Не вдалося створити користувача.',
  'user.error.oauthLoginFailed': 'Вхід через OAuth не вдався.',
  'user.error.unauthorized': 'Неавторизовано',
  'user.error.passwordTooLong': 'Пароль має містити щонайбільше {{max}} символів',
  'user.error.passwordTooShort': 'Пароль має містити щонайменше {{min}} символів',
  'user.error.tooManyRequests': 'Забагато спроб. Зачекайте та спробуйте ще раз.',
  'user.error.webhookUnauthorized': 'Повідомлення про несанкціонований платіж',
  'user.error.credentialsNested':
    'Ця кінцева точка входу зчитує облікові дані на верхньому рівні, але це тіло вкладає їх під {{envelope}}. Встановіть loginEndpoint на маршрут, який розгортає цей конверт, або використовуйте createRequestHandler з mapRequest, щоб розгорнути req.body[ {{envelope}}] перед handlers.logIn.',
  'user.error.oauthStateMismatch': 'Невідповідність стану OAuth — можлива CSRF-атака',
  'user.error.avatarTooLarge': 'Аватар має містити {{max}} символів або менше.',
  'user.error.bioTooLong': 'Біографія має містити {{max}} символів або менше.',
  'user.error.noUpdatableFields': 'Не було надано полів, які можна оновлювати.',
  'user.error.oauthDataInvalid': "oauthData має бути об'єктом.",
  'user.error.subscriptionActivationRequiresVerification':
    'Активація підписки має пройти перевірку квитанції — використовуйте POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Для цього користувача не знайдено платіжного облікового запису {{provider}} .',
  'user.payment.portalFailed': 'Не вдалося відкрити платіжний портал {{provider}} .',
  'user.payment.portalNotSupported': '{{provider}} не пропонує платіжний портал.',
  'user.payment.subscriptionOwnershipMismatch': 'Ця підписка не належить вашому обліковому запису.',
  'user.payment.transactionAlreadyClaimed': "Ця покупка вже пов'язана з іншим обліковим записом.",
  'user.error.completeTargetMissing':
    'Не існує облікового запису з ідентифікатором, наданим як completeId.',
  'user.error.completeIdentityMismatch':
    "Надане ім'я користувача або електронна адреса не ідентифікують обліковий запис completeId.",
  'user.error.completeNotOwned':
    'Обліковий запис completeId входить через OAuth; його облікові дані тут не надаються.',
  'user.error.identityRequired':
    "Для налаштування потрібне ім'я користувача або електронна адреса для ідентифікації облікового запису.",
  'user.error.usernameEmailConflict':
    "Ім'я користувача та електронна адреса належать до двох різних існуючих облікових записів.",
  'user.error.oauthEmailCollision':
    'Для цієї електронної адреси вже існує обліковий запис. Будь ласка, увійдіть, використовуючи свій оригінальний метод, а потім підключіть цього постачальника послуг у налаштуваннях облікового запису.',
  'user.error.passwordPolicy': 'Пароль не відповідає вимогам безпеки.',
  'user.error.tooManyAttempts': 'Забагато невдалих спроб. Спробуйте пізніше.',
}
