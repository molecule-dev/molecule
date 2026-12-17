import type { UserTranslations } from './types.js'

/** User translations for Georgian. */
export const ka: UserTranslations = {
  'user.error.badRequest': 'Tsudi motkhovna.',
  'user.error.notFound': 'Ver moidzebna.',
  'user.error.failedToCreateSession': 'Sesiis shektsra ver mokherkhda.',
  'user.error.usernameRequired': 'Momkhmareblis sakheli sachiroa.',
  'user.error.passwordRequired': 'Paroli sachiroa.',
  'user.error.emailInvalid': 'Email aratsvalidia.',
  'user.error.usernameUnavailable': 'Momkhmareblis sakheli ar aris khelmisamisvdomia.',
  'user.error.emailAlreadyRegistered': 'Email ukve registrirebulia.',
  'user.error.failedToHashPassword': 'Parolis heshireba ver mokherkhda.',
  'user.error.invalidCredentials': 'Aratsvalidi rtsmunebadobebi.',
  'user.error.invalidTwoFactorToken': 'Aratsvalidi orpaqtoriani tokeni.',
  'user.error.twoFactorVerificationUnavailable':
    'Orpaqtoriani veripikacia ar aris khelmisamisvdomia.',
  'user.error.loginFailed': 'Shesvla ver mokherkhda.',
  'user.notification.newLogin': 'Akhali Shesvla',
  'user.notification.newLoginBody': 'Akhali shesvla {{deviceName}}-dan.',
  'user.error.usernameCannotBeEmpty': 'Momkhmareblis sakheli ar sheidzleba ikhos tsarieli.',
  'user.error.usernameInvalid':
    'მომხმარებლის სახელი შეიძლება შეიცავდეს მხოლოდ ასოებს, ციფრებს, წერტილებს, დეფისებს და ქვედა ხაზებს.',
  'user.error.bodyNestedUnderUser':
    'ეს მოთხოვნა თავის ველებს "user"-ში ათავსებს; გაგზავნეთ მომხმარებლის სახელი, ელფოსტა და პაროლი ზედა დონეზე.',
  'user.error.failedToUpdateUser': 'Momkhmareblis ganakhlieba ver mokherkhda.',
  'user.error.failedToDeleteUser': 'Momkhmareblis tsashla ver mokherkhda.',
  'user.error.failedToReadUser': 'Momkhmareblis tsaakitkhva ver mokherkhda.',
  'user.error.emailRequired': 'Email sachiroa.',
  'user.email.passwordResetSubject': '{{appName}} - Parolis ghhdgadgena',
  'user.email.passwordResetText': 'Tqveni parolis ghhdgadgenis tokenia: {{token}}',
  'user.email.passwordResetLink': 'Aaghhdginet Tqveni paroli: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Tqveni parolis ghhdgadgenis tokenia: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Aaghhdginet Tqveni paroli</a></p>',
  'user.error.failedToProcessPasswordReset': 'Parolis ghhdgadgenies damamushaveba ver mokherkhda.',
  'user.error.passwordResetUnavailable': 'პაროლის აღდგენა მიუწვდომელია.',
  'user.error.newPasswordRequired': 'Akhali paroli sachiroa.',
  'user.error.currentPasswordRequired': 'Mimdinare paroli sachiroa.',
  'user.error.currentPasswordIncorrect': 'Mimdinare paroli arastoria.',
  'user.error.failedToUpdatePassword': 'Parolis ganakhlieba ver mokherkhda.',
  'user.error.planKeyRequired': 'planKey sachiroa.',
  'user.error.invalidPlan': 'Aratsvalidi gegma.',
  'user.error.failedToUpdateSubscription': 'Gamotseris ganakhlieba ver mokherkhda.',
  'user.error.failedToUpdatePlan': 'Gegmis ganakhlieba ver mokherkhda.',
  'user.error.twoFactorNotAvailable': 'Orpaqtoriani autentipikacia ar aris khelmisamisvdomia.',
  'user.error.twoFactorRequiresPassword':
    'Orpaqtoriani autentipikacia chartulia am angarishze. Gasagrdzeleblad shedit tqveni email-it da parolit.',
  'user.error.tokenRequired': 'Tokeni sachiroa.',
  'user.error.noPendingTwoFactorSetup':
    'Molodinis orpaqtoriani daqeneba ar arsebobs. Gamoizeniet "setup" moqmedobit.',
  'user.error.invalidToken': 'Aratsvalidi tokeni.',
  'user.error.twoFactorRequired': 'Orpaqtoriani kodi sachiroa.',
  'user.error.twoFactorNotEnabled': 'Orpaqtoriani ar aris chartuli.',
  'user.error.invalidAction': 'Aratsvalidi moqmedeba. Gamoiqenet "setup", "enable" an "disable".',
  'user.error.twoFactorOperationFailed': 'Orpaqtoriani operatsia ver mokherkhda.',
  'user.error.oauthServerNotConfigured': 'OAuth serveri "{{server}}" ar aris konphiguratsirebulia.',
  'user.error.oauthVerificationFailed': 'OAuth veripikacia ver mokherkhda.',
  'user.error.failedToCreateUser': 'Momkhmareblis shektsra ver mokherkhda.',
  'user.error.oauthLoginFailed': 'OAuth shesvla ver mokherkhda.',
  'user.error.unauthorized': 'არაავტორიზებული',
  'user.error.passwordTooLong': 'პაროლი უნდა შეიცავდეს მაქსიმუმ {{max}} სიმბოლოს',
  'user.error.passwordTooShort': 'პაროლი უნდა იყოს მინიმუმ {{min}} სიმბოლო',
  'user.error.tooManyRequests': 'ძალიან ბევრი მცდელობაა. გთხოვთ, დაელოდოთ და ხელახლა სცადოთ.',
  'user.error.webhookUnauthorized': 'არაავტორიზებული გადახდის შეტყობინება',
  'user.error.credentialsNested':
    'ეს შესვლის ბოლო წერტილი კითხულობს ავტორიზაციის მონაცემებს ზედა დონეზე, მაგრამ ეს body ათავსებს მათ {{envelope}} ქვეშ. დააყენეთ loginEndpoint იმ მარშრუტზე, რომელიც ხსნის ამ კონვერტს, ან გამოიყენეთ createRequestHandler mapRequest-თან ერთად req.body[ {{envelope}}]-ის გასახსნელად handlers.logIn-მდე.',
  'user.error.oauthStateMismatch': 'OAuth-ის მდგომარეობის შეუსაბამობა — შესაძლო CSRF შეტევა',
  'user.error.avatarTooLarge': 'ავატარის ზომა უნდა იყოს {{max}} ან ნაკლები სიმბოლო.',
  'user.error.bioTooLong': 'ბიოგრაფია უნდა შეიცავდეს {{max}} ან ნაკლებ სიმბოლოს.',
  'user.error.noUpdatableFields': 'განახლებადი ველები არ იყო მოცემული.',
  'user.error.oauthDataInvalid': 'oauthData უნდა იყოს ობიექტი.',
  'user.error.subscriptionActivationRequiresVerification':
    'გამოწერის გააქტიურება უნდა გაიაროს ქვითრის დადასტურება — გამოიყენეთ POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'ამ მომხმარებლისთვის {{provider}} გადახდის ანგარიში ვერ მოიძებნა.',
  'user.payment.portalFailed': '{{provider}} გადახდის პორტალის გახსნა ვერ მოხერხდა.',
  'user.payment.portalNotSupported': '{{provider}} არ გთავაზობთ გადახდის პორტალს.',
  'user.payment.subscriptionOwnershipMismatch': 'ეს გამოწერა თქვენს ანგარიშს არ ეკუთვნის.',
  'user.payment.transactionAlreadyClaimed': 'ეს შენაძენი უკვე დაკავშირებულია სხვა ანგარიშთან.',
  'user.error.completeTargetMissing': 'completeId-ად მოწოდებული ID-ით ანგარიში არ არსებობს.',
  'user.error.completeIdentityMismatch':
    'მოწოდებული მომხმარებლის სახელი ან ელ. ფოსტა არ ახდენს completeId ანგარიშის იდენტიფიცირებას.',
  'user.error.completeNotOwned':
    'completeId ანგარიში OAuth-ის მეშვეობით შედის სისტემაში; მისი ავტორიზაციის მონაცემები აქ არ არის მოცემული.',
  'user.error.identityRequired':
    'ანგარიშის იდენტიფიცირებისთვის, პროგრამირებისთვის საჭიროა მომხმარებლის სახელი ან ელ. ფოსტა.',
  'user.error.usernameEmailConflict':
    'მომხმარებლის სახელი და ელ. ფოსტა ორ სხვადასხვა არსებულ ანგარიშს ეკუთვნის.',
  'user.error.oauthEmailCollision':
    'ამ ელფოსტისთვის ანგარიში უკვე არსებობს. გთხოვთ, შეხვიდეთ სისტემაში თქვენი საწყისი მეთოდით, შემდეგ კი დააკავშიროთ ეს პროვაიდერი თქვენი ანგარიშის პარამეტრებიდან.',
  'user.error.passwordPolicy': 'პაროლი არ აკმაყოფილებს უსაფრთხოების მოთხოვნებს.',
  'user.error.tooManyAttempts': 'ძალიან ბევრი წარუმატებელი მცდელობა იყო. სცადეთ მოგვიანებით.',
}
