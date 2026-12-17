import type { UserTranslations } from './types.js'

/** User translations for Catalan. */
export const ca: UserTranslations = {
  'user.error.badRequest': 'Sol·licitud incorrecta.',
  'user.error.notFound': 'No trobat.',
  'user.error.failedToCreateSession': "No s'ha pogut crear la sessió.",
  'user.error.usernameRequired': "Es requereix un nom d'usuari.",
  'user.error.passwordRequired': 'Es requereix una contrasenya.',
  'user.error.emailInvalid': 'El correu electrònic no és vàlid.',
  'user.error.usernameUnavailable': "El nom d'usuari no està disponible.",
  'user.error.emailAlreadyRegistered': 'El correu electrònic ja està registrat.',
  'user.error.failedToHashPassword': "No s'ha pogut xifrar la contrasenya.",
  'user.error.invalidCredentials': 'Credencials no vàlides.',
  'user.error.invalidTwoFactorToken': 'Token de doble factor no vàlid.',
  'user.error.twoFactorVerificationUnavailable': 'Verificació de doble factor no disponible.',
  'user.error.loginFailed': "L'inici de sessió ha fallat.",
  'user.notification.newLogin': 'Nou inici de sessió',
  'user.notification.newLoginBody': 'Nou inici de sessió des de {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': "El nom d'usuari no pot estar buit.",
  'user.error.usernameInvalid':
    "El nom d'usuari només pot contenir lletres, números, punts, guions i guions baixos.",
  'user.error.bodyNestedUnderUser':
    'Aquest cos niua els seus camps sota "user"; envieu el nom d\'usuari, el correu electrònic i la contrasenya al nivell superior.',
  'user.error.failedToUpdateUser': "No s'ha pogut actualitzar l'usuari.",
  'user.error.failedToDeleteUser': "No s'ha pogut eliminar l'usuari.",
  'user.error.failedToReadUser': "No s'ha pogut llegir l'usuari.",
  'user.error.emailRequired': 'Es requereix un correu electrònic.',
  'user.email.passwordResetSubject': '{{appName}} - Restabliment de contrasenya',
  'user.email.passwordResetText': 'El vostre token de restabliment de contrasenya és: {{token}}',
  'user.email.passwordResetLink': 'Restabliu la vostra contrasenya a: {{url}}',
  'user.email.passwordResetHtml':
    '<p>El vostre token de restabliment de contrasenya és: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink':
    '<p><a href="{{url}}">Restabliu la vostra contrasenya</a></p>',
  'user.error.failedToProcessPasswordReset':
    "No s'ha pogut processar el restabliment de contrasenya.",
  'user.error.passwordResetUnavailable': 'El restabliment de la contrasenya no està disponible.',
  'user.error.newPasswordRequired': 'Es requereix una contrasenya nova.',
  'user.error.currentPasswordRequired': 'Es requereix la contrasenya actual.',
  'user.error.currentPasswordIncorrect': 'La contrasenya actual és incorrecta.',
  'user.error.failedToUpdatePassword': "No s'ha pogut actualitzar la contrasenya.",
  'user.error.planKeyRequired': 'Es requereix planKey.',
  'user.error.invalidPlan': 'Pla no vàlid.',
  'user.error.failedToUpdateSubscription': "No s'ha pogut actualitzar la subscripció.",
  'user.error.failedToUpdatePlan': "No s'ha pogut actualitzar el pla.",
  'user.error.twoFactorNotAvailable': "L'autenticació de doble factor no està disponible.",
  'user.error.twoFactorRequiresPassword':
    "L'autenticació de doble factor està activada en aquest compte. Inicieu la sessió amb el vostre correu electrònic i contrasenya per continuar.",
  'user.error.tokenRequired': 'Es requereix un token.',
  'user.error.noPendingTwoFactorSetup':
    'No hi ha cap configuració de doble factor pendent. Crideu primer amb l\'acció "setup".',
  'user.error.invalidToken': 'Token no vàlid.',
  'user.error.twoFactorRequired': 'Es requereix un codi de doble factor.',
  'user.error.twoFactorNotEnabled': 'El doble factor no està activat.',
  'user.error.invalidAction': 'Acció no vàlida. Utilitzeu "setup", "enable" o "disable".',
  'user.error.twoFactorOperationFailed': "L'operació de doble factor ha fallat.",
  'user.error.oauthServerNotConfigured': 'El servidor OAuth "{{server}}" no està configurat.',
  'user.error.oauthVerificationFailed': 'La verificació OAuth ha fallat.',
  'user.error.failedToCreateUser': "No s'ha pogut crear l'usuari.",
  'user.error.oauthLoginFailed': "L'inici de sessió OAuth ha fallat.",
  'user.error.unauthorized': 'No autoritzat',
  'user.error.passwordTooLong': 'La contrasenya ha de tenir com a màxim {{max}} caràcters',
  'user.error.passwordTooShort': 'La contrasenya ha de tenir com a mínim {{min}} caràcters',
  'user.error.tooManyRequests': 'Massa intents. Si us plau, espereu i torneu-ho a intentar.',
  'user.error.webhookUnauthorized': 'Notificació de pagament no autoritzat',
  'user.error.credentialsNested':
    "Aquest punt final d'inici de sessió llegeix les credencials al nivell superior, però aquest cos les imbrica sota {{envelope}}. Defineix loginEndpoint a la ruta que desembolica aquest sobre o utilitza createRequestHandler amb mapRequest per desembolicar req.body[ {{envelope}}] abans de handlers.logIn.",
  'user.error.oauthStateMismatch': "Discrepància d'estat d'OAuth: possible atac CSRF",
  'user.error.avatarTooLarge': "L'avatar ha de tenir {{max}} caràcters o menys.",
  'user.error.bioTooLong': 'La biografia ha de tenir {{max}} caràcters o menys.',
  'user.error.noUpdatableFields': "No s'han proporcionat camps actualitzables.",
  'user.error.oauthDataInvalid': 'oauthData ha de ser un objecte.',
  'user.error.subscriptionActivationRequiresVerification':
    "L'activació de la subscripció ha de passar per la verificació del rebut; utilitzeu POST /users /:id/verify-payment/:provider.",
  'user.payment.noBillingAccount':
    "No s'ha trobat cap compte de facturació {{provider}} per a aquest usuari.",
  'user.payment.portalFailed': "No s'ha pogut obrir el portal de facturació {{provider}} .",
  'user.payment.portalNotSupported': '{{provider}} no ofereix un portal de facturació.',
  'user.payment.subscriptionOwnershipMismatch': 'Aquesta subscripció no pertany al teu compte.',
  'user.payment.transactionAlreadyClaimed': 'Aquesta compra ja està associada a un altre compte.',
  'user.error.completeTargetMissing':
    "No existeix cap compte amb l'identificador proporcionat com a completeId.",
  'user.error.completeIdentityMismatch':
    "El nom d'usuari o el correu electrònic proporcionat no identifica el compte completeId.",
  'user.error.completeNotOwned':
    "El compte completeId inicia la sessió a través d'OAuth; les seves credencials no es proporcionen aquí.",
  'user.error.identityRequired':
    "El provisionament necessita un nom d'usuari o un correu electrònic per identificar el compte.",
  'user.error.usernameEmailConflict':
    "El nom d'usuari i el correu electrònic pertanyen a dos comptes existents diferents.",
  'user.error.oauthEmailCollision':
    'Ja existeix un compte per a aquest correu electrònic. Si us plau, inicia la sessió amb el teu mètode original i, a continuació, enllaça aquest proveïdor des de la configuració del teu compte.',
  'user.error.passwordPolicy': 'La contrasenya no compleix els requisits de seguretat.',
  'user.error.tooManyAttempts': 'Massa intents fallits. Torna-ho a provar més tard.',
}
