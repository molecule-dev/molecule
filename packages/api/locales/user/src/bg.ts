import type { UserTranslations } from './types.js'

/** User translations for Bulgarian. */
export const bg: UserTranslations = {
  'user.error.badRequest': 'Невалидна заявка.',
  'user.error.notFound': 'Не е намерено.',
  'user.error.failedToCreateSession': 'Неуспешно създаване на сесия.',
  'user.error.usernameRequired': 'Потребителското име е задължително.',
  'user.error.passwordRequired': 'Паролата е задължителна.',
  'user.error.emailInvalid': 'Имейлът е невалиден.',
  'user.error.usernameUnavailable': 'Потребителското име не е налично.',
  'user.error.emailAlreadyRegistered': 'Имейлът вече е регистриран.',
  'user.error.failedToHashPassword': 'Неуспешно хеширане на паролата.',
  'user.error.invalidCredentials': 'Невалидни идентификационни данни.',
  'user.error.invalidTwoFactorToken': 'Невалиден двуфакторен токен.',
  'user.error.twoFactorVerificationUnavailable': 'Двуфакторната верификация не е налична.',
  'user.error.loginFailed': 'Неуспешно влизане.',
  'user.notification.newLogin': 'Ново влизане',
  'user.notification.newLoginBody': 'Ново влизане от {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Потребителското име не може да бъде празно.',
  'user.error.usernameInvalid':
    'Потребителското име може да съдържа само букви, цифри, точки, тирета и долни черти.',
  'user.error.bodyNestedUnderUser':
    'Тази заявка влага полетата си в "user"; изпратете потребителско име, имейл и парола на най-горното ниво.',
  'user.error.failedToUpdateUser': 'Неуспешно актуализиране на потребителя.',
  'user.error.failedToDeleteUser': 'Неуспешно изтриване на потребителя.',
  'user.error.failedToReadUser': 'Неуспешно четене на потребителя.',
  'user.error.emailRequired': 'Имейлът е задължителен.',
  'user.email.passwordResetSubject': '{{appName}} - Нулиране на парола',
  'user.email.passwordResetText': 'Вашият токен за нулиране на парола е: {{token}}',
  'user.email.passwordResetLink': 'Нулирайте паролата си на: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Вашият токен за нулиране на парола е: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Нулирайте паролата си</a></p>',
  'user.error.failedToProcessPasswordReset': 'Неуспешна обработка на нулиране на парола.',
  'user.error.passwordResetUnavailable': 'Нулирането на паролата не е налично.',
  'user.error.newPasswordRequired': 'Новата парола е задължителна.',
  'user.error.currentPasswordRequired': 'Текущата парола е задължителна.',
  'user.error.currentPasswordIncorrect': 'Текущата парола е неправилна.',
  'user.error.failedToUpdatePassword': 'Неуспешно актуализиране на паролата.',
  'user.error.planKeyRequired': 'planKey е задължителен.',
  'user.error.invalidPlan': 'Невалиден план.',
  'user.error.failedToUpdateSubscription': 'Неуспешно актуализиране на абонамента.',
  'user.error.failedToUpdatePlan': 'Неуспешно актуализиране на плана.',
  'user.error.twoFactorNotAvailable': 'Двуфакторната автентикация не е налична.',
  'user.error.twoFactorRequiresPassword':
    'Двуфакторната автентикация е активирана за този акаунт. Влезте с имейл и парола, за да продължите.',
  'user.error.tokenRequired': 'Токенът е задължителен.',
  'user.error.noPendingTwoFactorSetup':
    'Няма чакаща двуфакторна настройка. Извикайте с действие "setup" първо.',
  'user.error.invalidToken': 'Невалиден токен.',
  'user.error.twoFactorRequired': 'Изисква се двуфакторен код.',
  'user.error.twoFactorNotEnabled': 'Двуфакторната автентикация не е активирана.',
  'user.error.invalidAction': 'Невалидно действие. Използвайте "setup", "enable" или "disable".',
  'user.error.twoFactorOperationFailed': 'Двуфакторната операция е неуспешна.',
  'user.error.oauthServerNotConfigured': 'OAuth сървър "{{server}}" не е конфигуриран.',
  'user.error.oauthVerificationFailed': 'OAuth верификацията е неуспешна.',
  'user.error.failedToCreateUser': 'Неуспешно създаване на потребител.',
  'user.error.oauthLoginFailed': 'OAuth влизането е неуспешно.',
  'user.error.unauthorized': 'Неоторизирано',
  'user.error.passwordTooLong': 'Паролата трябва да съдържа най-много {{max}} знака',
  'user.error.passwordTooShort': 'Паролата трябва да е поне {{min}} знака',
  'user.error.tooManyRequests': 'Твърде много опити. Моля, изчакайте и опитайте отново.',
  'user.error.webhookUnauthorized': 'Известие за неоторизирано плащане',
  'user.error.credentialsNested':
    'Тази крайна точка за вход чете идентификационните данни на най-горно ниво, но това тяло ги влага под {{envelope}}. Задайте loginEndpoint на маршрута, който разопакова този плик, или използвайте createRequestHandler с mapRequest, за да разопаковате req.body[ {{envelope}}] преди handlers.logIn.',
  'user.error.oauthStateMismatch': 'Несъответствие на състоянието на OAuth — възможна CSRF атака',
  'user.error.avatarTooLarge': 'Аватарът трябва да съдържа {{max}} знака или по-малко.',
  'user.error.bioTooLong': 'Биографията трябва да е {{max}} знака или по-малко.',
  'user.error.noUpdatableFields': 'Не бяха предоставени полета за актуализиране.',
  'user.error.oauthDataInvalid': 'oauthData трябва да е обект.',
  'user.error.subscriptionActivationRequiresVerification':
    'Активирането на абонамента трябва да премине през проверка на разписката — използвайте POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Не е намерен акаунт за фактуриране {{provider}} за този потребител.',
  'user.payment.portalFailed': 'Не можа да се отвори порталът за фактуриране на {{provider}} .',
  'user.payment.portalNotSupported': '{{provider}} не предлага портал за фактуриране.',
  'user.payment.subscriptionOwnershipMismatch': 'Този абонамент не принадлежи към вашия акаунт.',
  'user.payment.transactionAlreadyClaimed': 'Тази покупка вече е свързана с друг акаунт.',
  'user.error.completeTargetMissing':
    'Не съществува акаунт с предоставения идентификатор като completeId.',
  'user.error.completeIdentityMismatch':
    'Предоставеното потребителско име или имейл адрес не идентифицира акаунта completeId.',
  'user.error.completeNotOwned':
    'Акаунтът completeId влиза чрез OAuth; неговите идентификационни данни не са предоставени тук.',
  'user.error.identityRequired':
    'Осигуряването изисква потребителско име или имейл, за да идентифицира акаунта.',
  'user.error.usernameEmailConflict':
    'Потребителското име и имейлът принадлежат на два различни съществуващи акаунта.',
  'user.error.oauthEmailCollision':
    'Вече съществува акаунт за този имейл адрес. Моля, влезте с оригиналния си метод, след което свържете този доставчик от настройките на акаунта си.',
  'user.error.passwordPolicy': 'Паролата не отговаря на изискванията за сигурност.',
  'user.error.tooManyAttempts': 'Твърде много неуспешни опити. Опитайте отново по-късно.',
}
