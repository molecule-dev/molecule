import type { UserTranslations } from './types.js'

/** User translations for Macedonian. */
export const mk: UserTranslations = {
  'user.error.badRequest': 'Невалидно барање.',
  'user.error.notFound': 'Не е пронајдено.',
  'user.error.failedToCreateSession': 'Неуспешно создавање на сесија.',
  'user.error.usernameRequired': 'Корисничкото име е задолжително.',
  'user.error.passwordRequired': 'Лозинката е задолжителна.',
  'user.error.emailInvalid': 'Е-поштата е невалидна.',
  'user.error.usernameUnavailable': 'Корисничкото име не е достапно.',
  'user.error.emailAlreadyRegistered': 'Е-поштата е веќе регистрирана.',
  'user.error.failedToHashPassword': 'Неуспешно хеширање на лозинката.',
  'user.error.invalidCredentials': 'Невалидни акредитиви.',
  'user.error.invalidTwoFactorToken': 'Невалиден двофакторски токен.',
  'user.error.twoFactorVerificationUnavailable': 'Двофакторската верификација е недостапна.',
  'user.error.loginFailed': 'Најавата не успеа.',
  'user.notification.newLogin': 'Нова најава',
  'user.notification.newLoginBody': 'Нова најава од {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Корисничкото име не може да биде празно.',
  'user.error.usernameInvalid':
    'Корисничкото име може да содржи само букви, бројки, точки, цртички и долни црти.',
  'user.error.bodyNestedUnderUser':
    'Ова барање ги вгнездува своите полиња под "user"; испратете корисничко име, е-пошта и лозинка на највисокото ниво.',
  'user.error.failedToUpdateUser': 'Неуспешно ажурирање на корисникот.',
  'user.error.failedToDeleteUser': 'Неуспешно бришење на корисникот.',
  'user.error.failedToReadUser': 'Неуспешно читање на корисникот.',
  'user.error.emailRequired': 'Е-поштата е задолжителна.',
  'user.email.passwordResetSubject': '{{appName}} - Ресетирање на лозинка',
  'user.email.passwordResetText': 'Вашиот токен за ресетирање на лозинка е: {{token}}',
  'user.email.passwordResetLink': 'Ресетирајте ја лозинката на: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Вашиот токен за ресетирање на лозинка е: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Ресетирајте ја лозинката</a></p>',
  'user.error.failedToProcessPasswordReset': 'Неуспешна обработка на ресетирање на лозинка.',
  'user.error.passwordResetUnavailable': 'Ресетирањето на лозинката не е достапно.',
  'user.error.newPasswordRequired': 'Новата лозинка е задолжителна.',
  'user.error.currentPasswordRequired': 'Тековната лозинка е задолжителна.',
  'user.error.currentPasswordIncorrect': 'Тековната лозинка е неточна.',
  'user.error.failedToUpdatePassword': 'Неуспешно ажурирање на лозинката.',
  'user.error.planKeyRequired': 'planKey е задолжителен.',
  'user.error.invalidPlan': 'Невалиден план.',
  'user.error.failedToUpdateSubscription': 'Неуспешно ажурирање на претплатата.',
  'user.error.failedToUpdatePlan': 'Неуспешно ажурирање на планот.',
  'user.error.twoFactorNotAvailable': 'Двофакторската автентикација не е достапна.',
  'user.error.twoFactorRequiresPassword':
    'Двофакторската автентикација е овозможена на оваа сметка. Најавете се со е-пошта и лозинка за да продолжите.',
  'user.error.tokenRequired': 'Токенот е задолжителен.',
  'user.error.noPendingTwoFactorSetup':
    'Нема двофакторско поставување на чекање. Повикајте со акција "setup" прво.',
  'user.error.invalidToken': 'Невалиден токен.',
  'user.error.twoFactorRequired': 'Потребен е двофакторски код.',
  'user.error.twoFactorNotEnabled': 'Двофакторската автентикација не е овозможена.',
  'user.error.invalidAction': 'Невалидна акција. Користете "setup", "enable" или "disable".',
  'user.error.twoFactorOperationFailed': 'Двофакторската операција не успеа.',
  'user.error.oauthServerNotConfigured': 'OAuth серверот "{{server}}" не е конфигуриран.',
  'user.error.oauthVerificationFailed': 'OAuth верификацијата не успеа.',
  'user.error.failedToCreateUser': 'Неуспешно создавање на корисник.',
  'user.error.oauthLoginFailed': 'OAuth најавата не успеа.',
  'user.error.unauthorized': 'Неовластено',
  'user.error.passwordTooLong': 'Лозинката мора да има најмногу {{max}} знаци',
  'user.error.passwordTooShort': 'Лозинката мора да има најмалку {{min}} знаци',
  'user.error.tooManyRequests': 'Премногу обиди. Ве молиме почекајте и обидете се повторно.',
  'user.error.webhookUnauthorized': 'Известување за неовластено плаќање',
  'user.error.credentialsNested':
    'Оваа крајна точка за најавување ги чита акредитивите на највисоко ниво, но ова тело ги вгнездува под {{envelope}}. Поставете го loginEndpoint на рутата што го одмотува овој плик или користете createRequestHandler со mapRequest за да го одмотите req.body[ {{envelope}}] пред handlers.logIn.',
  'user.error.oauthStateMismatch': 'Несовпаѓање на состојбата на OAuth — можен CSRF напад',
  'user.error.avatarTooLarge': 'Аватарот мора да има {{max}} или помалку знаци.',
  'user.error.bioTooLong': 'Биографијата мора да има {{max}} или помалку знаци.',
  'user.error.noUpdatableFields': 'Не беа обезбедени полиња за ажурирање.',
  'user.error.oauthDataInvalid': 'oauthData мора да биде објект.',
  'user.error.subscriptionActivationRequiresVerification':
    'Активирањето на претплатата мора да помине низ проверка на сметката — користете POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Не е пронајдена сметка за наплата {{provider}} за овој корисник.',
  'user.payment.portalFailed': 'Не може да се отвори порталот за наплата {{provider}} .',
  'user.payment.portalNotSupported': '{{provider}} не нуди портал за наплата.',
  'user.payment.subscriptionOwnershipMismatch': 'Оваа претплата не припаѓа на вашата сметка.',
  'user.payment.transactionAlreadyClaimed': 'Оваа купување е веќе поврзана со друга сметка.',
  'user.error.completeTargetMissing':
    'Не постои сметка со идентификаторот наведен како completeId.',
  'user.error.completeIdentityMismatch':
    'Наведеното корисничко име или е-пошта не ја идентификува сметката completeId.',
  'user.error.completeNotOwned':
    'Сметката completeId се најавува преку OAuth; нејзините акредитиви не се наведени тука.',
  'user.error.identityRequired':
    'За обезбедување е потребно корисничко име или е-пошта за да се идентификува сметката.',
  'user.error.usernameEmailConflict':
    'Корисничкото име и е-поштата припаѓаат на две различни постоечки сметки.',
  'user.error.oauthEmailCollision':
    'Веќе постои сметка за оваа е-пошта. Најавете се со вашиот оригинален метод, а потоа поврзете го овој провајдер од поставките на вашата сметка.',
  'user.error.passwordPolicy': 'Лозинката не ги исполнува безбедносните барања.',
  'user.error.tooManyAttempts': 'Премногу неуспешни обиди. Обидете се повторно подоцна.',
}
