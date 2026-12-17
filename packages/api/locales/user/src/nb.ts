import type { UserTranslations } from './types.js'

/** User translations for Norwegian Bokmål. */
export const nb: UserTranslations = {
  'user.error.badRequest': 'Ugyldig forespørsel.',
  'user.error.notFound': 'Ikke funnet.',
  'user.error.failedToCreateSession': 'Kunne ikke opprette økt.',
  'user.error.usernameRequired': 'Brukernavn er påkrevd.',
  'user.error.passwordRequired': 'Passord er påkrevd.',
  'user.error.emailInvalid': 'E-post er ugyldig.',
  'user.error.usernameUnavailable': 'Brukernavn er ikke tilgjengelig.',
  'user.error.emailAlreadyRegistered': 'E-post er allerede registrert.',
  'user.error.failedToHashPassword': 'Kunne ikke hashe passord.',
  'user.error.invalidCredentials': 'Ugyldige legitimasjonsopplysninger.',
  'user.error.invalidTwoFactorToken': 'Ugyldig tofaktor-token.',
  'user.error.twoFactorVerificationUnavailable': 'Tofaktor-verifisering utilgjengelig.',
  'user.error.loginFailed': 'Innlogging mislyktes.',
  'user.notification.newLogin': 'Ny innlogging',
  'user.notification.newLoginBody': 'Ny innlogging fra {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Brukernavn kan ikke være tomt.',
  'user.error.usernameInvalid':
    'Brukernavnet kan bare inneholde bokstaver, tall, punktum, bindestreker og understreker.',
  'user.error.bodyNestedUnderUser':
    'Denne forespørselen legger feltene sine under "user"; send brukernavn, e-post og passord på øverste nivå.',
  'user.error.failedToUpdateUser': 'Kunne ikke oppdatere bruker.',
  'user.error.failedToDeleteUser': 'Kunne ikke slette bruker.',
  'user.error.failedToReadUser': 'Kunne ikke lese bruker.',
  'user.error.emailRequired': 'E-post er påkrevd.',
  'user.email.passwordResetSubject': '{{appName}} - Tilbakestilling av passord',
  'user.email.passwordResetText': 'Ditt token for tilbakestilling av passord er: {{token}}',
  'user.email.passwordResetLink': 'Tilbakestill passordet ditt på: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Ditt token for tilbakestilling av passord er: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Tilbakestill passordet ditt</a></p>',
  'user.error.failedToProcessPasswordReset': 'Kunne ikke behandle tilbakestilling av passord.',
  'user.error.passwordResetUnavailable': 'Tilbakestilling av passord er ikke tilgjengelig.',
  'user.error.newPasswordRequired': 'Nytt passord er påkrevd.',
  'user.error.currentPasswordRequired': 'Nåværende passord er påkrevd.',
  'user.error.currentPasswordIncorrect': 'Nåværende passord er feil.',
  'user.error.failedToUpdatePassword': 'Kunne ikke oppdatere passord.',
  'user.error.planKeyRequired': 'planKey er påkrevd.',
  'user.error.invalidPlan': 'Ugyldig plan.',
  'user.error.failedToUpdateSubscription': 'Kunne ikke oppdatere abonnement.',
  'user.error.failedToUpdatePlan': 'Kunne ikke oppdatere plan.',
  'user.error.twoFactorNotAvailable': 'Tofaktor-autentisering er ikke tilgjengelig.',
  'user.error.twoFactorRequiresPassword':
    'Tofaktor-autentisering er aktivert på denne kontoen. Logg inn med e-post og passord for å fortsette.',
  'user.error.tokenRequired': 'Token er påkrevd.',
  'user.error.noPendingTwoFactorSetup':
    'Ingen ventende tofaktor-oppsett. Kall med handlingen "setup" først.',
  'user.error.invalidToken': 'Ugyldig token.',
  'user.error.twoFactorRequired': 'En tofaktor-kode er påkrevd.',
  'user.error.twoFactorNotEnabled': 'Tofaktor er ikke aktivert.',
  'user.error.invalidAction': 'Ugyldig handling. Bruk "setup", "enable" eller "disable".',
  'user.error.twoFactorOperationFailed': 'Tofaktor-operasjon mislyktes.',
  'user.error.oauthServerNotConfigured': 'OAuth-server "{{server}}" er ikke konfigurert.',
  'user.error.oauthVerificationFailed': 'OAuth-verifisering mislyktes.',
  'user.error.failedToCreateUser': 'Kunne ikke opprette bruker.',
  'user.error.oauthLoginFailed': 'OAuth-innlogging mislyktes.',
  'user.error.unauthorized': 'Uautorisert',
  'user.error.passwordTooLong': 'Passordet må inneholde maksimalt {{max}} tegn',
  'user.error.passwordTooShort': 'Passordet må være minst {{min}} tegn',
  'user.error.tooManyRequests': 'For mange forsøk. Vent litt og prøv på nytt.',
  'user.error.webhookUnauthorized': 'Varsel om uautorisert betaling',
  'user.error.credentialsNested':
    'Dette påloggingsendepunktet leser legitimasjonsinformasjon på toppnivå, men denne kroppen nester dem under {{envelope}}. Sett loginEndpoint til ruten som pakker ut denne konvolutten, eller bruk createRequestHandler med mapRequest for å pakke ut req.body[ {{envelope}}] før handlers.logIn.',
  'user.error.oauthStateMismatch': 'OAuth-tilstandsavvik – mulig CSRF-angrep',
  'user.error.avatarTooLarge': 'Avataren må være på {{max}} tegn eller færre.',
  'user.error.bioTooLong': 'Biografien må være på maksimalt {{max}} tegn.',
  'user.error.noUpdatableFields': 'Ingen oppdaterbare felt ble oppgitt.',
  'user.error.oauthDataInvalid': 'oauthData må være et objekt.',
  'user.error.subscriptionActivationRequiresVerification':
    'Abonnementaktivering må gå gjennom kvitteringsverifisering – bruk POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Ingen {{provider}}-faktureringskonto funnet for denne brukeren.',
  'user.payment.portalFailed': 'Kunne ikke åpne faktureringsportalen for {{provider}} .',
  'user.payment.portalNotSupported': '{{provider}} tilbyr ikke en faktureringsportal.',
  'user.payment.subscriptionOwnershipMismatch': 'Dette abonnementet tilhører ikke kontoen din.',
  'user.payment.transactionAlreadyClaimed': 'Dette kjøpet er allerede knyttet til en annen konto.',
  'user.error.completeTargetMissing':
    'Det finnes ingen konto med ID-en som er oppgitt som completeId.',
  'user.error.completeIdentityMismatch':
    'Det oppgitte brukernavnet eller e-postadressen identifiserer ikke completeId-kontoen.',
  'user.error.completeNotOwned':
    'completeId-kontoen logger seg på via OAuth; legitimasjonene er ikke oppgitt her.',
  'user.error.identityRequired':
    'Provisionering krever et brukernavn eller en e-postadresse for å identifisere kontoen.',
  'user.error.usernameEmailConflict':
    'Brukernavnet og e-postadressen tilhører to forskjellige eksisterende kontoer.',
  'user.error.oauthEmailCollision':
    'Det finnes allerede en konto for denne e-postadressen. Logg inn med den opprinnelige metoden din, og koble deretter til denne leverandøren fra kontoinnstillingene dine.',
  'user.error.passwordPolicy': 'Passordet oppfyller ikke sikkerhetskravene.',
  'user.error.tooManyAttempts': 'For mange mislykkede forsøk. Prøv igjen senere.',
}
