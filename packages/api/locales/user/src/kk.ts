import type { UserTranslations } from './types.js'

/** User translations for Kazakh. */
export const kk: UserTranslations = {
  'user.error.badRequest': 'Жарамсыз сұраныс.',
  'user.error.notFound': 'Табылмады.',
  'user.error.failedToCreateSession': 'Сеанс жасау сәтсіз аяқталды.',
  'user.error.usernameRequired': 'Пайдаланушы аты қажет.',
  'user.error.passwordRequired': 'Құпия сөз қажет.',
  'user.error.emailInvalid': 'Электрондық пошта жарамсыз.',
  'user.error.usernameUnavailable': 'Пайдаланушы аты қолжетімсіз.',
  'user.error.emailAlreadyRegistered': 'Электрондық пошта бұрыннан тіркелген.',
  'user.error.failedToHashPassword': 'Құпия сөзді хэштеу сәтсіз аяқталды.',
  'user.error.invalidCredentials': 'Жарамсыз тіркелгі деректері.',
  'user.error.invalidTwoFactorToken': 'Жарамсыз екі факторлы токен.',
  'user.error.twoFactorVerificationUnavailable': 'Екі факторлы тексеру қолжетімсіз.',
  'user.error.loginFailed': 'Кіру сәтсіз аяқталды.',
  'user.notification.newLogin': 'Жаңа кіру',
  'user.notification.newLoginBody': '{{deviceName}} құрылғысынан жаңа кіру.',
  'user.error.usernameCannotBeEmpty': 'Пайдаланушы аты бос болуы мүмкін емес.',
  'user.error.usernameInvalid':
    'Пайдаланушы атында тек әріптер, сандар, нүктелер, сызықшалар және астын сызу белгілері болуы мүмкін.',
  'user.error.bodyNestedUnderUser':
    'Бұл сұрау өрістерін "user" ішіне орналастырады; пайдаланушы атын, электрондық поштаны және құпиясөзді жоғарғы деңгейде жіберіңіз.',
  'user.error.failedToUpdateUser': 'Пайдаланушыны жаңарту сәтсіз аяқталды.',
  'user.error.failedToDeleteUser': 'Пайдаланушыны жою сәтсіз аяқталды.',
  'user.error.failedToReadUser': 'Пайдаланушыны оқу сәтсіз аяқталды.',
  'user.error.emailRequired': 'Электрондық пошта қажет.',
  'user.email.passwordResetSubject': '{{appName}} - Құпия сөзді қалпына келтіру',
  'user.email.passwordResetText': 'Құпия сөзді қалпына келтіру токені: {{token}}',
  'user.email.passwordResetLink': 'Құпия сөзіңізді мына жерде қалпына келтіріңіз: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Құпия сөзді қалпына келтіру токені: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Құпия сөзді қалпына келтіру</a></p>',
  'user.error.failedToProcessPasswordReset': 'Құпия сөзді қалпына келтіруді өңдеу сәтсіз аяқталды.',
  'user.error.passwordResetUnavailable': 'Құпия сөзді қалпына келтіру қолжетімсіз.',
  'user.error.newPasswordRequired': 'Жаңа құпия сөз қажет.',
  'user.error.currentPasswordRequired': 'Ағымдағы құпия сөз қажет.',
  'user.error.currentPasswordIncorrect': 'Ағымдағы құпия сөз дұрыс емес.',
  'user.error.failedToUpdatePassword': 'Құпия сөзді жаңарту сәтсіз аяқталды.',
  'user.error.planKeyRequired': 'planKey қажет.',
  'user.error.invalidPlan': 'Жарамсыз жоспар.',
  'user.error.failedToUpdateSubscription': 'Жазылымды жаңарту сәтсіз аяқталды.',
  'user.error.failedToUpdatePlan': 'Жоспарды жаңарту сәтсіз аяқталды.',
  'user.error.twoFactorNotAvailable': 'Екі факторлы аутентификация қолжетімсіз.',
  'user.error.twoFactorRequiresPassword':
    'Бұл аккаунтта екі факторлы аутентификация қосулы. Жалғастыру үшін электрондық пошта мен құпия сөзіңізбен кіріңіз.',
  'user.error.tokenRequired': 'Токен қажет.',
  'user.error.noPendingTwoFactorSetup':
    'Күтудегі екі факторлы орнату жоқ. Алдымен "setup" арқылы шақырыңыз.',
  'user.error.invalidToken': 'Жарамсыз токен.',
  'user.error.twoFactorRequired': 'Екі факторлы код қажет.',
  'user.error.twoFactorNotEnabled': 'Екі факторлы қосылмаған.',
  'user.error.invalidAction': 'Жарамсыз әрекет. "setup", "enable" немесе "disable" пайдаланыңыз.',
  'user.error.twoFactorOperationFailed': 'Екі факторлы операция сәтсіз аяқталды.',
  'user.error.oauthServerNotConfigured': 'OAuth сервері "{{server}}" конфигурацияланбаған.',
  'user.error.oauthVerificationFailed': 'OAuth тексеруі сәтсіз аяқталды.',
  'user.error.failedToCreateUser': 'Пайдаланушы жасау сәтсіз аяқталды.',
  'user.error.oauthLoginFailed': 'OAuth кіру сәтсіз аяқталды.',
  'user.error.unauthorized': 'Рұқсат етілмеген',
  'user.error.passwordTooLong': 'Құпия сөз ең көбі {{max}} таңбадан тұруы керек',
  'user.error.passwordTooShort': 'Құпия сөз кемінде {{min}} таңбадан тұруы керек',
  'user.error.tooManyRequests': 'Тым көп әрекет жасалды. Күте тұрып, қайталап көріңіз.',
  'user.error.webhookUnauthorized': 'Рұқсат етілмеген төлем туралы хабарландыру',
  'user.error.credentialsNested':
    'Бұл кіру нүктесі жоғарғы деңгейде тіркелгі деректерін оқиды, бірақ бұл дене оларды {{envelope}} астында орналастырады. loginEndpoint функциясын осы конвертті ашатын маршрутқа орнатыңыз немесе handlers.logIn алдында req.body[ {{envelope}}] файлын ашу үшін mapRequest функциясымен бірге createRequestHandler функциясын пайдаланыңыз.',
  'user.error.oauthStateMismatch': 'OAuth күйінің сәйкессіздігі — CSRF шабуылы болуы мүмкін',
  'user.error.avatarTooLarge': 'Аватар {{max}} таңбадан немесе одан аз болуы керек.',
  'user.error.bioTooLong': 'Өмірбаян {{max}} таңбадан тұруы керек немесе одан аз болуы керек.',
  'user.error.noUpdatableFields': 'Жаңартылатын өрістер берілмеді.',
  'user.error.oauthDataInvalid': 'oauthData нысан болуы керек.',
  'user.error.subscriptionActivationRequiresVerification':
    'Жазылымды белсендіру түбіртекті тексеруден өтуі керек — POST /users /:id/verify-payment/:provider пайдаланыңыз.',
  'user.payment.noBillingAccount':
    'Бұл пайдаланушы үшін {{provider}} төлем есептік жазбасы табылмады.',
  'user.payment.portalFailed': '{{provider}} төлем порталын ашу мүмкін болмады.',
  'user.payment.portalNotSupported': '{{provider}} төлем порталын ұсынбайды.',
  'user.payment.subscriptionOwnershipMismatch': 'Бұл жазылым сіздің аккаунтыңызға тиесілі емес.',
  'user.payment.transactionAlreadyClaimed':
    'Бұл сатып алу басқа есептік жазбамен байланыстырылған.',
  'user.error.completeTargetMissing':
    'completeId ретінде берілген идентификатормен ешқандай тіркелгі жоқ.',
  'user.error.completeIdentityMismatch':
    'Берілген пайдаланушы аты немесе электрондық пошта толық ID тіркелгісін анықтамайды.',
  'user.error.completeNotOwned':
    'completeId тіркелгісі OAuth арқылы кіреді; оның тіркелгі деректері мұнда берілмеген.',
  'user.error.identityRequired':
    'Тіркелгіні анықтау үшін пайдаланушы аты немесе электрондық пошта қажет.',
  'user.error.usernameEmailConflict':
    'Пайдаланушы аты мен электрондық пошта екі түрлі қолданыстағы тіркелгіге тиесілі.',
  'user.error.oauthEmailCollision':
    'Бұл электрондық пошта үшін тіркелгі бұрыннан бар. Бастапқы әдісіңізбен кіріңіз, содан кейін тіркелгі параметрлерінен осы провайдерді байланыстырыңыз.',
  'user.error.passwordPolicy': 'Құпия сөз қауіпсіздік талаптарына сай келмейді.',
  'user.error.tooManyAttempts': 'Тым көп сәтсіз әрекеттер жасалды. Кейінірек қайталап көріңіз.',
}
