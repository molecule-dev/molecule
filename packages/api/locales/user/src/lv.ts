import type { UserTranslations } from './types.js'

/** User translations for Latvian. */
export const lv: UserTranslations = {
  'user.error.badRequest': 'Slikts pieprasījums.',
  'user.error.notFound': 'Nav atrasts.',
  'user.error.failedToCreateSession': 'Neizdevās izveidot sesiju.',
  'user.error.usernameRequired': 'Nepieciešams lietotājvārds.',
  'user.error.passwordRequired': 'Nepieciešama parole.',
  'user.error.emailInvalid': 'E-pasts nav derīgs.',
  'user.error.usernameUnavailable': 'Lietotājvārds nav pieejams.',
  'user.error.emailAlreadyRegistered': 'E-pasts jau reģistrēts.',
  'user.error.failedToHashPassword': 'Neizdevās jaukt paroli.',
  'user.error.invalidCredentials': 'Nederīgi akreditācijas dati.',
  'user.error.invalidTwoFactorToken': 'Nederīgs divfaktoru žetons.',
  'user.error.twoFactorVerificationUnavailable': 'Divfaktoru verifikācija nav pieejama.',
  'user.error.loginFailed': 'Pieteikšanās neizdevās.',
  'user.notification.newLogin': 'Jauna Pieteikšanās',
  'user.notification.newLoginBody': 'Jauna pieteikšanās no {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Lietotājvārds nevar būt tukšs.',
  'user.error.usernameInvalid':
    'Lietotājvārdā drīkst būt tikai burti, cipari, punkti, defises un pasvītras.',
  'user.error.bodyNestedUnderUser':
    'Šis pieprasījums ievieto savus laukus zem "user"; sūtiet lietotājvārdu, e-pastu un paroli augšējā līmenī.',
  'user.error.failedToUpdateUser': 'Neizdevās atjaunināt lietotāju.',
  'user.error.failedToDeleteUser': 'Neizdevās dzēst lietotāju.',
  'user.error.failedToReadUser': 'Neizdevās nolasīt lietotāju.',
  'user.error.emailRequired': 'Nepieciešams e-pasts.',
  'user.email.passwordResetSubject': '{{appName}} - Paroles Atiestatīšana',
  'user.email.passwordResetText': 'Jūsu paroles atiestatīšanas žetons ir: {{token}}',
  'user.email.passwordResetLink': 'Atiestatiet paroli: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Jūsu paroles atiestatīšanas žetons ir: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Atiestatiet paroli</a></p>',
  'user.error.failedToProcessPasswordReset': 'Neizdevās apstrādāt paroles atiestatīšanu.',
  'user.error.passwordResetUnavailable': 'Paroles atiestatīšana nav pieejama.',
  'user.error.newPasswordRequired': 'Nepieciešama jauna parole.',
  'user.error.currentPasswordRequired': 'Nepieciešama pašreizējā parole.',
  'user.error.currentPasswordIncorrect': 'Pašreizējā parole ir nepareiza.',
  'user.error.failedToUpdatePassword': 'Neizdevās atjaunināt paroli.',
  'user.error.planKeyRequired': 'Nepieciešams planKey.',
  'user.error.invalidPlan': 'Nederīgs plāns.',
  'user.error.failedToUpdateSubscription': 'Neizdevās atjaunināt abonēšanu.',
  'user.error.failedToUpdatePlan': 'Neizdevās atjaunināt plānu.',
  'user.error.twoFactorNotAvailable': 'Divfaktoru autentifikācija nav pieejama.',
  'user.error.twoFactorRequiresPassword':
    'Šajā kontā ir iespējota divfaktoru autentifikācija. Lai turpinātu, pierakstieties ar e-pastu un paroli.',
  'user.error.tokenRequired': 'Nepieciešams žetons.',
  'user.error.noPendingTwoFactorSetup':
    'Nav gaidošu divfaktoru iestatīšanu. Izsauciet ar darbību "setup".',
  'user.error.invalidToken': 'Nederīgs žetons.',
  'user.error.twoFactorRequired': 'Nepieciešams divfaktoru kods.',
  'user.error.twoFactorNotEnabled': 'Divfaktoru autentifikācija nav iespējota.',
  'user.error.invalidAction': 'Nederīga darbība. Izmantojiet "setup", "enable" vai "disable".',
  'user.error.twoFactorOperationFailed': 'Divfaktoru operācija neizdevās.',
  'user.error.oauthServerNotConfigured': 'OAuth serveris "{{server}}" nav konfigurēts.',
  'user.error.oauthVerificationFailed': 'OAuth verifikācija neizdevās.',
  'user.error.failedToCreateUser': 'Neizdevās izveidot lietotāju.',
  'user.error.oauthLoginFailed': 'OAuth pieteikšanās neizdevās.',
  'user.error.unauthorized': 'Neautorizēts',
  'user.error.passwordTooLong': 'Parolei jābūt ne garākai par {{max}} rakstzīmēm',
  'user.error.passwordTooShort': 'Parolei jābūt vismaz {{min}} rakstzīmju garai',
  'user.error.tooManyRequests': 'Pārāk daudz mēģinājumu. Lūdzu, uzgaidiet un mēģiniet vēlreiz.',
  'user.error.webhookUnauthorized': 'Paziņojums par neautorizētu maksājumu',
  'user.error.credentialsNested':
    'Šis pieteikšanās galapunkts nolasa akreditācijas datus augšējā līmenī, bet šis pamatteksts tos ligzdo zem {{envelope}}. Iestatiet loginEndpoint uz maršrutu, kas atver šo aploksni, vai izmantojiet createRequestHandler ar mapRequest, lai atvērtu req.body[ {{envelope}}] pirms handlers.logIn.',
  'user.error.oauthStateMismatch': 'OAuth stāvokļa neatbilstība — iespējams CSRF uzbrukums',
  'user.error.avatarTooLarge': 'Avatāram jābūt ne garākam par {{max}} rakstzīmēm.',
  'user.error.bioTooLong': 'Biogrāfijas garums nedrīkst pārsniegt {{max}} rakstzīmes.',
  'user.error.noUpdatableFields': 'Nav norādīti atjaunināmi lauki.',
  'user.error.oauthDataInvalid': 'oauthData ir jābūt objektam.',
  'user.error.subscriptionActivationRequiresVerification':
    'Abonementa aktivizēšanai ir jāiziet cauri kvīts verifikācijai — izmantojiet POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Šim lietotājam nav atrasts neviens {{provider}} norēķinu konts.',
  'user.payment.portalFailed': 'Nevarēja atvērt {{provider}} norēķinu portālu.',
  'user.payment.portalNotSupported': '{{provider}} nepiedāvā norēķinu portālu.',
  'user.payment.subscriptionOwnershipMismatch': 'Šis abonements nepieder jūsu kontam.',
  'user.payment.transactionAlreadyClaimed': 'Šis pirkums jau ir saistīts ar citu kontu.',
  'user.error.completeTargetMissing': 'Nav konta ar norādīto ID kā completeId.',
  'user.error.completeIdentityMismatch':
    'Norādītais lietotājvārds vai e-pasta adrese neidentificē completeId kontu.',
  'user.error.completeNotOwned':
    '“completeId” konts piesakās, izmantojot OAuth; tā akreditācijas dati šeit netiek nodrošināti.',
  'user.error.identityRequired':
    'Nodrošināšanai ir nepieciešams lietotājvārds vai e-pasts, lai identificētu kontu.',
  'user.error.usernameEmailConflict':
    'Lietotājvārds un e-pasts pieder diviem dažādiem esošiem kontiem.',
  'user.error.oauthEmailCollision':
    'Šim e-pastam jau pastāv konts. Lūdzu, piesakieties, izmantojot sākotnējo metodi, un pēc tam konta iestatījumos saistiet šo pakalpojumu sniedzēju.',
  'user.error.passwordPolicy': 'Parole neatbilst drošības prasībām.',
  'user.error.tooManyAttempts': 'Pārāk daudz neveiksmīgu mēģinājumu. Mēģiniet vēlreiz vēlāk.',
}
