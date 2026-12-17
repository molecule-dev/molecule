import type { UserTranslations } from './types.js'

/** User translations for Welsh. */
export const cy: UserTranslations = {
  'user.error.badRequest': 'Cais gwael.',
  'user.error.notFound': 'Heb ei ganfod.',
  'user.error.failedToCreateSession': 'Methwyd creu sesiwn.',
  'user.error.usernameRequired': 'Mae angen enw defnyddiwr.',
  'user.error.passwordRequired': 'Mae angen cyfrinair.',
  'user.error.emailInvalid': 'E-bost annilys.',
  'user.error.usernameUnavailable': 'Enw defnyddiwr ddim ar gael.',
  'user.error.emailAlreadyRegistered': "E-bost eisoes wedi'i gofrestru.",
  'user.error.failedToHashPassword': 'Methwyd hasio cyfrinair.',
  'user.error.invalidCredentials': 'Manylion annilys.',
  'user.error.invalidTwoFactorToken': 'Tocyn dau-ffactor annilys.',
  'user.error.twoFactorVerificationUnavailable': 'Dilysu dau-ffactor ddim ar gael.',
  'user.error.loginFailed': 'Mewngofnodi wedi methu.',
  'user.notification.newLogin': 'Mewngofnodiad Newydd',
  'user.notification.newLoginBody': 'Mewngofnodiad newydd o {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Ni all enw defnyddiwr fod yn wag.',
  'user.error.usernameInvalid':
    'Dim ond llythrennau, rhifau, dotiau, cysylltnodau a thanlinellau y gall enw defnyddiwr eu cynnwys.',
  'user.error.bodyNestedUnderUser':
    'Mae\'r corff hwn yn nythu ei feysydd o dan "user"; anfonwch enw defnyddiwr, e-bost a chyfrinair ar y lefel uchaf.',
  'user.error.failedToUpdateUser': 'Methwyd diweddaru defnyddiwr.',
  'user.error.failedToDeleteUser': 'Methwyd dileu defnyddiwr.',
  'user.error.failedToReadUser': 'Methwyd darllen defnyddiwr.',
  'user.error.emailRequired': 'Mae angen e-bost.',
  'user.email.passwordResetSubject': '{{appName}} - Ailosod Cyfrinair',
  'user.email.passwordResetText': 'Eich tocyn ailosod cyfrinair yw: {{token}}',
  'user.email.passwordResetLink': 'Ailosodwch eich cyfrinair yn: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Eich tocyn ailosod cyfrinair yw: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Ailosodwch eich cyfrinair</a></p>',
  'user.error.failedToProcessPasswordReset': 'Methwyd prosesu ailosod cyfrinair.',
  'user.error.passwordResetUnavailable': 'Nid yw ailosod cyfrinair ar gael.',
  'user.error.newPasswordRequired': 'Mae angen cyfrinair newydd.',
  'user.error.currentPasswordRequired': 'Mae angen cyfrinair presennol.',
  'user.error.currentPasswordIncorrect': 'Cyfrinair presennol yn anghywir.',
  'user.error.failedToUpdatePassword': 'Methwyd diweddaru cyfrinair.',
  'user.error.planKeyRequired': 'Mae angen planKey.',
  'user.error.invalidPlan': 'Cynllun annilys.',
  'user.error.failedToUpdateSubscription': 'Methwyd diweddaru tanysgrifiad.',
  'user.error.failedToUpdatePlan': 'Methwyd diweddaru cynllun.',
  'user.error.twoFactorNotAvailable': 'Nid yw dilysu dau-ffactor ar gael.',
  'user.error.twoFactorRequiresPassword':
    "Mae dilysu dau-ffactor wedi'i alluogi ar y cyfrif hwn. Mewngofnodwch gyda'ch e-bost a'ch cyfrinair i barhau.",
  'user.error.tokenRequired': 'Mae angen tocyn.',
  'user.error.noPendingTwoFactorSetup':
    'Dim gosodiad dau-ffactor yn aros. Galwch gyda gweithred "setup" yn gyntaf.',
  'user.error.invalidToken': 'Tocyn annilys.',
  'user.error.twoFactorRequired': 'Mae angen cod dau-ffactor.',
  'user.error.twoFactorNotEnabled': "Nid yw dau-ffactor wedi'i alluogi.",
  'user.error.invalidAction': 'Gweithred annilys. Defnyddiwch "setup", "enable", neu "disable".',
  'user.error.twoFactorOperationFailed': 'Gweithrediad dau-ffactor wedi methu.',
  'user.error.oauthServerNotConfigured': 'Gweinydd OAuth "{{server}}" heb ei ffurfweddu.',
  'user.error.oauthVerificationFailed': 'Dilysu OAuth wedi methu.',
  'user.error.failedToCreateUser': 'Methwyd creu defnyddiwr.',
  'user.error.oauthLoginFailed': 'Mewngofnodi OAuth wedi methu.',
  'user.error.unauthorized': 'Heb awdurdod',
  'user.error.passwordTooLong': "Rhaid i'r cyfrinair fod yn {{max}} nod ar y mwyaf",
  'user.error.passwordTooShort': "Rhaid i'r cyfrinair fod o leiaf {{min}} nod",
  'user.error.tooManyRequests': 'Gormod o ymdrechion. Arhoswch a cheisiwch eto.',
  'user.error.webhookUnauthorized': 'Hysbysiad taliad heb awdurdod',
  'user.error.credentialsNested':
    "Mae'r pwynt terfyn mewngofnodi hwn yn darllen manylion mewngofnodi ar y lefel uchaf, ond mae'r corff hwn yn eu nythu o dan {{envelope}}. Gosodwch loginEndpoint i'r llwybr sy'n dadlapio'r amlen hon, neu defnyddiwch createRequestHandler gyda mapRequest i ddadlapio req.body[ {{envelope}}] cyn handlers.logIn.",
  'user.error.oauthStateMismatch': 'Anghysondeb cyflwr OAuth — ymosodiad CSRF posibl',
  'user.error.avatarTooLarge': "Rhaid i'r avatar fod yn {{max}} nod neu lai.",
  'user.error.bioTooLong': "Rhaid i'r bio fod yn {{max}} nod neu lai.",
  'user.error.noUpdatableFields': 'Ni ddarparwyd unrhyw feysydd y gellir eu diweddaru.',
  'user.error.oauthDataInvalid': 'Rhaid i oauthData fod yn wrthrych.',
  'user.error.subscriptionActivationRequiresVerification':
    'Rhaid i actifadu tanysgrifiad fynd trwy ddilysu derbynneb — defnyddiwch POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Ni chanfuwyd cyfrif bilio {{provider}} ar gyfer y defnyddiwr hwn.',
  'user.payment.portalFailed': 'Methwyd agor porth bilio {{provider}} .',
  'user.payment.portalNotSupported': 'Nid yw {{provider}} yn cynnig porth bilio.',
  'user.payment.subscriptionOwnershipMismatch': "Nid yw'r tanysgrifiad hwn yn perthyn i'ch cyfrif.",
  'user.payment.transactionAlreadyClaimed':
    "Mae'r pryniant hwn eisoes wedi'i gysylltu â chyfrif arall.",
  'user.error.completeTargetMissing':
    "Nid oes cyfrif yn bodoli gyda'r ID a ddarparwyd fel completeId.",
  'user.error.completeIdentityMismatch':
    "Nid yw'r enw defnyddiwr na'r e-bost a ddarparwyd yn adnabod y cyfrif completeId.",
  'user.error.completeNotOwned':
    "Mae'r cyfrif completeId yn mewngofnodi drwy OAuth; nid yw ei fanylion mewngofnodi wedi'u darparu yma.",
  'user.error.identityRequired':
    'Mae angen enw defnyddiwr neu gyfeiriad e-bost ar gyfer darparu i adnabod y cyfrif.',
  'user.error.usernameEmailConflict':
    "Mae'r enw defnyddiwr a'r e-bost yn perthyn i ddau gyfrif gwahanol sy'n bodoli eisoes.",
  'user.error.oauthEmailCollision':
    "Mae cyfrif eisoes yn bodoli ar gyfer yr e-bost hwn. Mewngofnodwch gyda'ch dull gwreiddiol, yna cysylltwch y darparwr hwn o osodiadau eich cyfrif.",
  'user.error.passwordPolicy': "Nid yw'r cyfrinair yn bodloni'r gofynion diogelwch.",
  'user.error.tooManyAttempts':
    'Gormod o ymdrechion aflwyddiannus. Rhowch gynnig arall arni yn nes ymlaen.',
}
