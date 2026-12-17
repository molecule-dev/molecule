import type { UserTranslations } from './types.js'

/** User translations for Basque. */
export const eu: UserTranslations = {
  'user.error.badRequest': 'Eskaera okerra.',
  'user.error.notFound': 'Ez da aurkitu.',
  'user.error.failedToCreateSession': 'Ezin izan da saioa sortu.',
  'user.error.usernameRequired': 'Erabiltzaile-izena beharrezkoa da.',
  'user.error.passwordRequired': 'Pasahitza beharrezkoa da.',
  'user.error.emailInvalid': 'Helbide elektronikoa baliogabea da.',
  'user.error.usernameUnavailable': 'Erabiltzaile-izena ez dago erabilgarri.',
  'user.error.emailAlreadyRegistered': 'Helbide elektronikoa dagoeneko erregistratuta dago.',
  'user.error.failedToHashPassword': 'Ezin izan da pasahitza enkriptatu.',
  'user.error.invalidCredentials': 'Kredentzial baliogabeak.',
  'user.error.invalidTwoFactorToken': 'Bi faktoreko token baliogabea.',
  'user.error.twoFactorVerificationUnavailable': 'Bi faktoreko egiaztapena ez dago erabilgarri.',
  'user.error.loginFailed': 'Saioa hasteak huts egin du.',
  'user.notification.newLogin': 'Saio-hasiera berria',
  'user.notification.newLoginBody': 'Saio-hasiera berria {{deviceName}} gailutik.',
  'user.error.usernameCannotBeEmpty': 'Erabiltzaile-izena ezin da hutsik egon.',
  'user.error.usernameInvalid':
    'Erabiltzaile-izenak letrak, zenbakiak, puntuak, marratxoak eta azpimarrak soilik izan ditzake.',
  'user.error.bodyNestedUnderUser':
    'Gorputz honek bere eremuak "user" barruan habiaratzen ditu; bidali erabiltzaile-izena, posta eta pasahitza goiko mailan.',
  'user.error.failedToUpdateUser': 'Ezin izan da erabiltzailea eguneratu.',
  'user.error.failedToDeleteUser': 'Ezin izan da erabiltzailea ezabatu.',
  'user.error.failedToReadUser': 'Ezin izan da erabiltzailea irakurri.',
  'user.error.emailRequired': 'Helbide elektronikoa beharrezkoa da.',
  'user.email.passwordResetSubject': '{{appName}} - Pasahitza berrezartzea',
  'user.email.passwordResetText': 'Zure pasahitza berrezartzeko tokena hau da: {{token}}',
  'user.email.passwordResetLink': 'Berrezarri zure pasahitza hemen: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Zure pasahitza berrezartzeko tokena hau da: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Berrezarri zure pasahitza</a></p>',
  'user.error.failedToProcessPasswordReset': 'Ezin izan da pasahitzaren berrezarpena prozesatu.',
  'user.error.passwordResetUnavailable': 'Pasahitza berrezartzea ez dago erabilgarri.',
  'user.error.newPasswordRequired': 'Pasahitz berria beharrezkoa da.',
  'user.error.currentPasswordRequired': 'Uneko pasahitza beharrezkoa da.',
  'user.error.currentPasswordIncorrect': 'Uneko pasahitza okerra da.',
  'user.error.failedToUpdatePassword': 'Ezin izan da pasahitza eguneratu.',
  'user.error.planKeyRequired': 'planKey beharrezkoa da.',
  'user.error.invalidPlan': 'Plan baliogabea.',
  'user.error.failedToUpdateSubscription': 'Ezin izan da harpidetza eguneratu.',
  'user.error.failedToUpdatePlan': 'Ezin izan da plana eguneratu.',
  'user.error.twoFactorNotAvailable': 'Bi faktoreko autentifikazioa ez dago erabilgarri.',
  'user.error.twoFactorRequiresPassword':
    'Bi faktoreko autentifikazioa gaituta dago kontu honetan. Jarraitzeko, hasi saioa zure posta elektronikoarekin eta pasahitzarekin.',
  'user.error.tokenRequired': 'Tokena beharrezkoa da.',
  'user.error.noPendingTwoFactorSetup':
    'Ez dago bi faktoreko konfigurazio zain. Deitu lehenik "setup" ekintzarekin.',
  'user.error.invalidToken': 'Token baliogabea.',
  'user.error.twoFactorRequired': 'Bi faktoreko kodea beharrezkoa da.',
  'user.error.twoFactorNotEnabled': 'Bi faktorekoa ez dago gaituta.',
  'user.error.invalidAction': 'Ekintza baliogabea. Erabili "setup", "enable" edo "disable".',
  'user.error.twoFactorOperationFailed': 'Bi faktoreko eragiketak huts egin du.',
  'user.error.oauthServerNotConfigured': 'OAuth zerbitzaria "{{server}}" ez dago konfiguratuta.',
  'user.error.oauthVerificationFailed': 'OAuth egiaztapenak huts egin du.',
  'user.error.failedToCreateUser': 'Ezin izan da erabiltzailea sortu.',
  'user.error.oauthLoginFailed': 'OAuth saio-hasierak huts egin du.',
  'user.error.unauthorized': 'Baimenik gabe',
  'user.error.passwordTooLong': 'Pasahitzak gehienez {{max}} karaktere izan behar ditu',
  'user.error.passwordTooShort': 'Pasahitzak gutxienez {{min}} karaktere izan behar ditu',
  'user.error.tooManyRequests': 'Saiakera gehiegi. Itxaron eta saiatu berriro.',
  'user.error.webhookUnauthorized': 'Ordainketa baimenik gabeko jakinarazpena',
  'user.error.credentialsNested':
    'Saioa hasteko amaiera-puntu honek kredentzialak maila gorenean irakurtzen ditu, baina gorputz honek {{envelope}} azpian kokatzen ditu. Ezarri loginEndpoint gutun-azal hau askatzen duen ibilbidean, edo erabili createRequestHandler mapRequest-ekin req.body[ {{envelope}}] askatzeko handlers.logIn aurretik.',
  'user.error.oauthStateMismatch': 'OAuth egoeraren desadostasuna — CSRF eraso posiblea',
  'user.error.avatarTooLarge': 'Avatarrak {{max}} karaktere edo gutxiago izan behar ditu.',
  'user.error.bioTooLong': 'Biografiak {{max}} karaktere edo gutxiago izan behar ditu.',
  'user.error.noUpdatableFields': 'Ez da eremu eguneraturik eman.',
  'user.error.oauthDataInvalid': 'oauthData objektu bat izan behar da.',
  'user.error.subscriptionActivationRequiresVerification':
    'Harpidetzaren aktibazioa ordainagiriaren egiaztapen baten bidez egin behar da — erabili POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Ez da {{provider}} fakturazio konturik aurkitu erabiltzaile honetarako.',
  'user.payment.portalFailed': 'Ezin izan da {{provider}} fakturazio ataria ireki.',
  'user.payment.portalNotSupported': '{{provider}}-k ez du fakturazio ataririk eskaintzen.',
  'user.payment.subscriptionOwnershipMismatch': 'Harpidetza hau ez dagokio zure kontuari.',
  'user.payment.transactionAlreadyClaimed':
    'Erosketa hau beste kontu batekin lotuta dago dagoeneko.',
  'user.error.completeTargetMissing': 'Ez dago completeId gisa emandako IDa duen konturik.',
  'user.error.completeIdentityMismatch':
    'Emandako erabiltzaile-izenak edo helbide elektronikoak ez du completeId kontua identifikatzen.',
  'user.error.completeNotOwned':
    'completeId kontuak OAuth bidez hasten du saioa; bere kredentzialak ez dira hemen ematen.',
  'user.error.identityRequired':
    'Hornidurak erabiltzaile-izen edo helbide elektroniko bat behar du kontua identifikatzeko.',
  'user.error.usernameEmailConflict':
    'Erabiltzaile-izena eta helbide elektronikoa bi kontu desberdinei dagozkie.',
  'user.error.oauthEmailCollision':
    'Badago kontu bat posta elektroniko honetarako. Hasi saioa zure jatorrizko metodoarekin eta lotu hornitzaile hau zure kontuaren ezarpenetatik.',
  'user.error.passwordPolicy': 'Pasahitzak ez ditu segurtasun-eskakizunak betetzen.',
  'user.error.tooManyAttempts': 'Saiakera huts gehiegi egin dira. Saiatu berriro geroago.',
}
