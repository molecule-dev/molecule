import type { UserTranslations } from './types.js'

/** User translations for Swedish. */
export const sv: UserTranslations = {
  'user.error.badRequest': 'Ogiltig begäran.',
  'user.error.notFound': 'Hittades inte.',
  'user.error.failedToCreateSession': 'Kunde inte skapa session.',
  'user.error.usernameRequired': 'Användarnamn krävs.',
  'user.error.passwordRequired': 'Lösenord krävs.',
  'user.error.emailInvalid': 'E-post är ogiltig.',
  'user.error.usernameUnavailable': 'Användarnamn är inte tillgängligt.',
  'user.error.emailAlreadyRegistered': 'E-post är redan registrerad.',
  'user.error.failedToHashPassword': 'Kunde inte hasha lösenord.',
  'user.error.invalidCredentials': 'Ogiltiga inloggningsuppgifter.',
  'user.error.invalidTwoFactorToken': 'Ogiltig tvåfaktorstoken.',
  'user.error.twoFactorVerificationUnavailable': 'Tvåfaktorsverifiering otillgänglig.',
  'user.error.loginFailed': 'Inloggning misslyckades.',
  'user.notification.newLogin': 'Ny inloggning',
  'user.notification.newLoginBody': 'Ny inloggning från {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Användarnamn kan inte vara tomt.',
  'user.error.usernameInvalid':
    'Användarnamnet får bara innehålla bokstäver, siffror, punkter, bindestreck och understreck.',
  'user.error.bodyNestedUnderUser':
    'Den här förfrågan lägger sina fält under "user"; skicka användarnamn, e-post och lösenord på översta nivån.',
  'user.error.failedToUpdateUser': 'Kunde inte uppdatera användare.',
  'user.error.failedToDeleteUser': 'Kunde inte ta bort användare.',
  'user.error.failedToReadUser': 'Kunde inte läsa användare.',
  'user.error.emailRequired': 'E-post krävs.',
  'user.email.passwordResetSubject': '{{appName}} - Återställning av lösenord',
  'user.email.passwordResetText': 'Din token för lösenordsåterställning är: {{token}}',
  'user.email.passwordResetLink': 'Återställ ditt lösenord på: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Din token för lösenordsåterställning är: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Återställ ditt lösenord</a></p>',
  'user.error.failedToProcessPasswordReset': 'Kunde inte behandla lösenordsåterställning.',
  'user.error.passwordResetUnavailable': 'Återställning av lösenord är inte tillgänglig.',
  'user.error.newPasswordRequired': 'Nytt lösenord krävs.',
  'user.error.currentPasswordRequired': 'Nuvarande lösenord krävs.',
  'user.error.currentPasswordIncorrect': 'Nuvarande lösenord är felaktigt.',
  'user.error.failedToUpdatePassword': 'Kunde inte uppdatera lösenord.',
  'user.error.planKeyRequired': 'planKey krävs.',
  'user.error.invalidPlan': 'Ogiltig plan.',
  'user.error.failedToUpdateSubscription': 'Kunde inte uppdatera abonnemang.',
  'user.error.failedToUpdatePlan': 'Kunde inte uppdatera plan.',
  'user.error.twoFactorNotAvailable': 'Tvåfaktorsautentisering är inte tillgänglig.',
  'user.error.twoFactorRequiresPassword':
    'Tvåfaktorsautentisering är aktiverad på detta konto. Logga in med din e-post och ditt lösenord för att fortsätta.',
  'user.error.tokenRequired': 'Token krävs.',
  'user.error.noPendingTwoFactorSetup':
    'Ingen pågående tvåfaktorsinställning. Anropa med åtgärden "setup" först.',
  'user.error.invalidToken': 'Ogiltig token.',
  'user.error.twoFactorRequired': 'En tvåfaktorskod krävs.',
  'user.error.twoFactorNotEnabled': 'Tvåfaktor är inte aktiverad.',
  'user.error.invalidAction': 'Ogiltig åtgärd. Använd "setup", "enable" eller "disable".',
  'user.error.twoFactorOperationFailed': 'Tvåfaktorsåtgärd misslyckades.',
  'user.error.oauthServerNotConfigured': 'OAuth-server "{{server}}" är inte konfigurerad.',
  'user.error.oauthVerificationFailed': 'OAuth-verifiering misslyckades.',
  'user.error.failedToCreateUser': 'Kunde inte skapa användare.',
  'user.error.oauthLoginFailed': 'OAuth-inloggning misslyckades.',
  'user.error.unauthorized': 'Obehörig',
  'user.error.passwordTooLong': 'Lösenordet får vara högst {{max}} tecken långt',
  'user.error.passwordTooShort': 'Lösenordet måste vara minst {{min}} tecken långt',
  'user.error.tooManyRequests': 'För många försök. Vänta och försök igen.',
  'user.error.webhookUnauthorized': 'Meddelande om obehörig betalning',
  'user.error.credentialsNested':
    'Denna inloggningsslutpunkt läser inloggningsuppgifter på den översta nivån, men den här brödtexten kapslar dem under {{envelope}}. Sätt loginEndpoint till den rutt som packar upp detta kuvert, eller använd createRequestHandler med mapRequest för att packa upp req.body[ {{envelope}}] före handlers.logIn.',
  'user.error.oauthStateMismatch': 'OAuth-tillståndsmatchning – möjlig CSRF-attack',
  'user.error.avatarTooLarge': 'Avataren måste vara högst {{max}} tecken lång.',
  'user.error.bioTooLong': 'Biografin måste vara högst {{max}} tecken lång.',
  'user.error.noUpdatableFields': 'Inga uppdateringsbara fält tillhandahölls.',
  'user.error.oauthDataInvalid': 'oauthData måste vara ett objekt.',
  'user.error.subscriptionActivationRequiresVerification':
    'Prenumerationsaktivering måste gå igenom kvittoverifiering — använd POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Inget {{provider}} faktureringskonto hittades för den här användaren.',
  'user.payment.portalFailed': 'Kunde inte öppna faktureringsportalen för {{provider}} .',
  'user.payment.portalNotSupported': '{{provider}} erbjuder inte en faktureringsportal.',
  'user.payment.subscriptionOwnershipMismatch': 'Den här prenumerationen tillhör inte ditt konto.',
  'user.payment.transactionAlreadyClaimed': 'Detta köp är redan kopplat till ett annat konto.',
  'user.error.completeTargetMissing': 'Inget konto finns med det angivna ID:t som completeId.',
  'user.error.completeIdentityMismatch':
    'Det angivna användarnamnet eller den angivna e-postadressen identifierar inte completeId-kontot.',
  'user.error.completeNotOwned':
    'completeId-kontot loggar in via OAuth; dess inloggningsuppgifter tillhandahålls inte här.',
  'user.error.identityRequired':
    'Provisionering kräver ett användarnamn eller en e-postadress för att identifiera kontot.',
  'user.error.usernameEmailConflict':
    'Användarnamnet och e-postadressen tillhör två olika befintliga konton.',
  'user.error.oauthEmailCollision':
    'Det finns redan ett konto för den här e-postadressen. Logga in med din ursprungliga metod och länka sedan den här leverantören från dina kontoinställningar.',
  'user.error.passwordPolicy': 'Lösenordet uppfyller inte säkerhetskraven.',
  'user.error.tooManyAttempts': 'För många misslyckade försök. Försök igen senare.',
}
