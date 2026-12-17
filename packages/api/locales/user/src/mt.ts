import type { UserTranslations } from './types.js'

/** User translations for Maltese. */
export const mt: UserTranslations = {
  'user.error.badRequest': 'Talba hazina.',
  'user.error.notFound': 'Ma nstabx.',
  'user.error.failedToCreateSession': 'Ma rnexxiex tohlok sessjoni.',
  'user.error.usernameRequired': 'Username mehtieg.',
  'user.error.passwordRequired': 'Password mehtiegha.',
  'user.error.emailInvalid': 'Email invalidu.',
  'user.error.usernameUnavailable': 'Username mhux disponibbli.',
  'user.error.emailAlreadyRegistered': 'Email diga registrat.',
  'user.error.failedToHashPassword': 'Ma rnexxiex tghamel hash tal-password.',
  'user.error.invalidCredentials': 'Kredenzjali invalidi.',
  'user.error.invalidTwoFactorToken': "Token ta' zewg fatturi invalidu.",
  'user.error.twoFactorVerificationUnavailable': "Verifika ta' zewg fatturi mhijiex disponibbli.",
  'user.error.loginFailed': 'Id-dhul falla.',
  'user.notification.newLogin': 'Dhul Gdid',
  'user.notification.newLoginBody': 'Dhul gdid minn {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Username ma jistax ikun vojt.',
  'user.error.usernameInvalid':
    "L-isem tal-utent jista' jkun fih biss ittri, numri, tikki, sing u sing taħt.",
  'user.error.bodyNestedUnderUser':
    'Dan il-korp ipoġġi l-oqsma tiegħu taħt "user"; ibgħat l-isem tal-utent, l-email u l-password fil-livell ta\' fuq.',
  'user.error.failedToUpdateUser': 'Ma rnexxiex taggorna l-utent.',
  'user.error.failedToDeleteUser': 'Ma rnexxiex thasssar l-utent.',
  'user.error.failedToReadUser': 'Ma rnexxiex taqra l-utent.',
  'user.error.emailRequired': 'Email mehtieg.',
  'user.email.passwordResetSubject': '{{appName}} - Reset tal-Password',
  'user.email.passwordResetText': 'It-token tar-reset tal-password tieghek huwa: {{token}}',
  'user.email.passwordResetLink': 'Irresetja l-password tieghek fuq: {{url}}',
  'user.email.passwordResetHtml':
    '<p>It-token tar-reset tal-password tieghek huwa: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Irresetja l-password tieghek</a></p>',
  'user.error.failedToProcessPasswordReset': 'Ma rnexxiex tipprocessa r-reset tal-password.',
  'user.error.passwordResetUnavailable': 'L-issettjar mill-ġdid tal-password mhuwiex disponibbli.',
  'user.error.newPasswordRequired': 'Password gdida mehtiegha.',
  'user.error.currentPasswordRequired': 'Password attwali mehtiegha.',
  'user.error.currentPasswordIncorrect': 'Password attwali mhijiex korretta.',
  'user.error.failedToUpdatePassword': 'Ma rnexxiex taggorna l-password.',
  'user.error.planKeyRequired': 'planKey mehtieg.',
  'user.error.invalidPlan': 'Pjan invalidu.',
  'user.error.failedToUpdateSubscription': 'Ma rnexxiex taggorna l-abbonament.',
  'user.error.failedToUpdatePlan': 'Ma rnexxiex taggorna l-pjan.',
  'user.error.twoFactorNotAvailable': "Awtentikazzjoni ta' zewg fatturi mhijiex disponibbli.",
  'user.error.twoFactorRequiresPassword':
    "L-awtentikazzjoni ta' zewg fatturi hija attivata fuq dan il-kont. Idhol bl-email u l-password tieghek biex tkompli.",
  'user.error.tokenRequired': 'Token mehtieg.',
  'user.error.noPendingTwoFactorSetup':
    'Ebda setup ta\' zewg fatturi pendenti. Sejjah bl-azzjoni "setup" l-ewwel.',
  'user.error.invalidToken': 'Token invalidu.',
  'user.error.twoFactorRequired': "Kodiċi ta' zewg fatturi mehtieg.",
  'user.error.twoFactorNotEnabled': 'Zewg fatturi mhux attivati.',
  'user.error.invalidAction': 'Azzjoni invalida. Uza "setup", "enable", jew "disable".',
  'user.error.twoFactorOperationFailed': "Operazzjoni ta' zewg fatturi falliet.",
  'user.error.oauthServerNotConfigured': 'Server OAuth "{{server}}" mhux konfigurat.',
  'user.error.oauthVerificationFailed': 'Verifika OAuth falliet.',
  'user.error.failedToCreateUser': 'Ma rnexxiex tohlok utent.',
  'user.error.oauthLoginFailed': 'Dhul OAuth falla.',
  'user.error.unauthorized': 'Mhux awtorizzat',
  'user.error.passwordTooLong': 'Il-password trid tkun fiha massimu ta {{max}} karattri',
  'user.error.passwordTooShort': "Il-password trid tkun ta' mill-inqas {{min}} karattri",
  'user.error.tooManyRequests': "Wisq tentattivi. Jekk jogħġbok stenna u erġa' pprova.",
  'user.error.webhookUnauthorized': "Notifika ta' ħlas mhux awtorizzat",
  'user.error.credentialsNested':
    "Dan l-endpoint tal-login jaqra l-kredenzjali fil-livell għoli, iżda dan il-body idaħħalhom taħt {{envelope}}. Issettja loginEndpoint għar-rotta li tiftaħ dan l-envelope, jew uża createRequestHandler ma' mapRequest biex tiftaħ req.body[ {{envelope}}] qabel handlers.logIn.",
  'user.error.oauthStateMismatch': "Nuqqas ta' qbil fl-istat tal-OAuth — attakk possibbli tas-CSRF",
  'user.error.avatarTooLarge': 'L-avatar irid ikun fih {{max}} karattri jew inqas.',
  'user.error.bioTooLong': 'Il-bijografija trid tkun {{max}} karattri jew inqas.',
  'user.error.noUpdatableFields': 'Ma ġew ipprovduti l-ebda oqsma aġġornabbli.',
  'user.error.oauthDataInvalid': 'oauthData trid tkun oġġett.',
  'user.error.subscriptionActivationRequiresVerification':
    'L-attivazzjoni tal-abbonament trid tgħaddi minn verifika tal-irċevuta — uża POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    "Ma nstab l-ebda kont tal-kontijiet ta' {{provider}} għal dan l-utent.",
  'user.payment.portalFailed': "Ma stajtx niftaħ il-portal tal-kontijiet ta' {{provider}} .",
  'user.payment.portalNotSupported': '{{provider}} ma joffrix portal tal-kontijiet.',
  'user.payment.subscriptionOwnershipMismatch': 'Din l-abbonament mhijiex tal-kont tiegħek.',
  'user.payment.transactionAlreadyClaimed': "Din ix-xirija diġà hija assoċjata ma' kont ieħor.",
  'user.error.completeTargetMissing': 'Ma jeżisti l-ebda kont bl-ID ipprovdut bħala completeId.',
  'user.error.completeIdentityMismatch':
    'L-isem tal-utent jew l-email ipprovdut ma jidentifikax il-kont completeId.',
  'user.error.completeNotOwned':
    "Il-kont completeId jilloggja permezz ta' OAuth; il-kredenzjali tiegħu mhumiex ipprovduti hawn.",
  'user.error.identityRequired':
    'Il-provvediment jeħtieġ isem tal-utent jew indirizz elettroniku biex jiġi identifikat il-kont.',
  'user.error.usernameEmailConflict':
    'L-isem tal-utent u l-email jappartjenu għal żewġ kontijiet eżistenti differenti.',
  'user.error.oauthEmailCollision':
    'Diġà jeżisti kont għal din l-email. Jekk jogħġbok idħol bil-metodu oriġinali tiegħek, imbagħad waħħal dan il-fornitur mis-settings tal-kont tiegħek.',
  'user.error.passwordPolicy': 'Il-password ma tissodisfax ir-rekwiżiti tas-sigurtà.',
  'user.error.tooManyAttempts': "Wisq tentattivi falluti. Erġa' pprova aktar tard.",
}
