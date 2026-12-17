import type { UserTranslations } from './types.js'

/** User translations for Czech. */
export const cs: UserTranslations = {
  'user.error.badRequest': 'Chybný požadavek.',
  'user.error.notFound': 'Nenalezeno.',
  'user.error.failedToCreateSession': 'Nepodařilo se vytvořit relaci.',
  'user.error.usernameRequired': 'Uživatelské jméno je povinné.',
  'user.error.passwordRequired': 'Heslo je povinné.',
  'user.error.emailInvalid': 'E-mail je neplatný.',
  'user.error.usernameUnavailable': 'Uživatelské jméno není dostupné.',
  'user.error.emailAlreadyRegistered': 'E-mail je již registrován.',
  'user.error.failedToHashPassword': 'Nepodařilo se zahashovat heslo.',
  'user.error.invalidCredentials': 'Neplatné přihlašovací údaje.',
  'user.error.invalidTwoFactorToken': 'Neplatný dvoufaktorový token.',
  'user.error.twoFactorVerificationUnavailable': 'Dvoufaktorové ověření nedostupné.',
  'user.error.loginFailed': 'Přihlášení selhalo.',
  'user.notification.newLogin': 'Nové přihlášení',
  'user.notification.newLoginBody': 'Nové přihlášení z {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Uživatelské jméno nesmí být prázdné.',
  'user.error.usernameInvalid':
    'Uživatelské jméno smí obsahovat pouze písmena, číslice, tečky, pomlčky a podtržítka.',
  'user.error.bodyNestedUnderUser':
    'Toto tělo vnořuje svá pole pod "user"; pošlete uživatelské jméno, e-mail a heslo na nejvyšší úrovni.',
  'user.error.failedToUpdateUser': 'Nepodařilo se aktualizovat uživatele.',
  'user.error.failedToDeleteUser': 'Nepodařilo se smazat uživatele.',
  'user.error.failedToReadUser': 'Nepodařilo se přečíst uživatele.',
  'user.error.emailRequired': 'E-mail je povinný.',
  'user.email.passwordResetSubject': '{{appName}} - Obnovení hesla',
  'user.email.passwordResetText': 'Váš token pro obnovení hesla je: {{token}}',
  'user.email.passwordResetLink': 'Obnovte heslo na: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Váš token pro obnovení hesla je: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Obnovte své heslo</a></p>',
  'user.error.failedToProcessPasswordReset': 'Nepodařilo se zpracovat obnovení hesla.',
  'user.error.passwordResetUnavailable': 'Obnovení hesla není dostupné.',
  'user.error.newPasswordRequired': 'Nové heslo je povinné.',
  'user.error.currentPasswordRequired': 'Aktuální heslo je povinné.',
  'user.error.currentPasswordIncorrect': 'Aktuální heslo je nesprávné.',
  'user.error.failedToUpdatePassword': 'Nepodařilo se aktualizovat heslo.',
  'user.error.planKeyRequired': 'planKey je povinný.',
  'user.error.invalidPlan': 'Neplatný plán.',
  'user.error.failedToUpdateSubscription': 'Nepodařilo se aktualizovat předplatné.',
  'user.error.failedToUpdatePlan': 'Nepodařilo se aktualizovat plán.',
  'user.error.twoFactorNotAvailable': 'Dvoufaktorové ověření není dostupné.',
  'user.error.twoFactorRequiresPassword':
    'Na tomto účtu je zapnuto dvoufaktorové ověření. Pokračujte přihlášením pomocí e-mailu a hesla.',
  'user.error.tokenRequired': 'Token je povinný.',
  'user.error.noPendingTwoFactorSetup':
    'Žádné čekající dvoufaktorové nastavení. Nejprve zavolejte s akcí "setup".',
  'user.error.invalidToken': 'Neplatný token.',
  'user.error.twoFactorRequired': 'Je vyžadován dvoufaktorový kód.',
  'user.error.twoFactorNotEnabled': 'Dvoufaktorové ověření není povoleno.',
  'user.error.invalidAction': 'Neplatná akce. Použijte "setup", "enable" nebo "disable".',
  'user.error.twoFactorOperationFailed': 'Dvoufaktorová operace selhala.',
  'user.error.oauthServerNotConfigured': 'OAuth server "{{server}}" není nakonfigurován.',
  'user.error.oauthVerificationFailed': 'OAuth ověření selhalo.',
  'user.error.failedToCreateUser': 'Nepodařilo se vytvořit uživatele.',
  'user.error.oauthLoginFailed': 'OAuth přihlášení selhalo.',
  'user.error.unauthorized': 'Neoprávněný',
  'user.error.passwordTooLong': 'Heslo musí mít maximálně {{max}} znaků',
  'user.error.passwordTooShort': 'Heslo musí mít alespoň {{min}} znaků',
  'user.error.tooManyRequests': 'Příliš mnoho pokusů. Počkejte a zkuste to znovu.',
  'user.error.webhookUnauthorized': 'Oznámení o neoprávněné platbě',
  'user.error.credentialsNested':
    'Tento koncový bod pro přihlášení čte přihlašovací údaje na nejvyšší úrovni, ale toto tělo je vnořuje pod {{envelope}}. Nastavte loginEndpoint na trasu, která tuto obálku rozbalí, nebo použijte createRequestHandler s mapRequest k rozbalení req.body[ {{envelope}}] před handlers.logIn.',
  'user.error.oauthStateMismatch': 'Neshoda stavu OAuth – možný útok CSRF',
  'user.error.avatarTooLarge': 'Avatar musí mít {{max}} znaků nebo méně.',
  'user.error.bioTooLong': 'Životopis musí mít {{max}} znaků nebo méně.',
  'user.error.noUpdatableFields': 'Nebyla poskytnuta žádná aktualizovatelná pole.',
  'user.error.oauthDataInvalid': 'oauthData musí být objekt.',
  'user.error.subscriptionActivationRequiresVerification':
    'Aktivace předplatného musí projít ověřením účtenky – použijte POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Pro tohoto uživatele nebyl nalezen žádný fakturační účet {{provider}} .',
  'user.payment.portalFailed': 'Nepodařilo se otevřít fakturační portál {{provider}} .',
  'user.payment.portalNotSupported': '{{provider}} nenabízí fakturační portál.',
  'user.payment.subscriptionOwnershipMismatch': 'Toto předplatné nepatří k vašemu účtu.',
  'user.payment.transactionAlreadyClaimed': 'Tento nákup je již přidružen k jinému účtu.',
  'user.error.completeTargetMissing': 'S ID uvedeným jako completeId neexistuje žádný účet.',
  'user.error.completeIdentityMismatch':
    'Zadané uživatelské jméno nebo e-mail neidentifikují účet completeId.',
  'user.error.completeNotOwned':
    'Účet completeId se přihlašuje přes OAuth; jeho přihlašovací údaje zde nejsou zřízeny.',
  'user.error.identityRequired':
    'Zřizování vyžaduje uživatelské jméno nebo e-mail k identifikaci účtu.',
  'user.error.usernameEmailConflict':
    'Uživatelské jméno a e-mail patří ke dvěma různým existujícím účtům.',
  'user.error.oauthEmailCollision':
    'Pro tento e-mail již existuje účet. Přihlaste se prosím původním způsobem a poté propojte tohoto poskytovatele v nastavení účtu.',
  'user.error.passwordPolicy': 'Heslo nesplňuje bezpečnostní požadavky.',
  'user.error.tooManyAttempts': 'Příliš mnoho neúspěšných pokusů. Zkuste to znovu později.',
}
