import type { UserTranslations } from './types.js'

/** User translations for Sinhala. */
export const si: UserTranslations = {
  'user.error.badRequest': 'නරක ඉල්ලීමක්.',
  'user.error.notFound': 'හමු නොවීය.',
  'user.error.failedToCreateSession': 'සැසිය සෑදීමට අසමත් විය.',
  'user.error.usernameRequired': 'පරිශීලක නාමය අවශ්‍යයි.',
  'user.error.passwordRequired': 'මුරපදය අවශ්‍යයි.',
  'user.error.emailInvalid': 'ඊමේල් අවලංගුයි.',
  'user.error.usernameUnavailable': 'පරිශීලක නාමය නොමැත.',
  'user.error.emailAlreadyRegistered': 'ඊමේල් දැනටමත් ලියාපදිංචි වී ඇත.',
  'user.error.failedToHashPassword': 'මුරපදය හැෂ් කිරීමට අසමත් විය.',
  'user.error.invalidCredentials': 'අවලංගු අක්තපත්‍ර.',
  'user.error.invalidTwoFactorToken': 'අවලංගු ද්වි-සාධක ටෝකනය.',
  'user.error.twoFactorVerificationUnavailable': 'ද්වි-සාධක සත්‍යාපනය නොමැත.',
  'user.error.loginFailed': 'පිවිසීම අසාර්ථක විය.',
  'user.notification.newLogin': 'නව පිවිසීම',
  'user.notification.newLoginBody': '{{deviceName}} වෙතින් නව පිවිසීම.',
  'user.error.usernameCannotBeEmpty': 'පරිශීලක නාමය හිස් විය නොහැක.',
  'user.error.usernameInvalid':
    'පරිශීලක නාමයේ අකුරු, ඉලක්කම්, තිත්, යටි ඉරි සහ හයිෆන් පමණක් තිබිය හැක.',
  'user.error.bodyNestedUnderUser':
    'මෙම ඉල්ලීම එහි ක්ෂේත්‍ර "user" යටතේ තබයි; පරිශීලක නාමය, ඊමේල් සහ මුරපදය ඉහළම මට්ටමේ යවන්න.',
  'user.error.failedToUpdateUser': 'පරිශීලකයා යාවත්කාලීන කිරීමට අසමත් විය.',
  'user.error.failedToDeleteUser': 'පරිශීලකයා මකා දැමීමට අසමත් විය.',
  'user.error.failedToReadUser': 'පරිශීලකයා කියවීමට අසමත් විය.',
  'user.error.emailRequired': 'ඊමේල් අවශ්‍යයි.',
  'user.email.passwordResetSubject': '{{appName}} - මුරපද යළි පිහිටුවීම',
  'user.email.passwordResetText': 'ඔබේ මුරපද යළි පිහිටුවීම් ටෝකනය: {{token}}',
  'user.email.passwordResetLink': 'මෙහි ඔබේ මුරපදය යළි පිහිටුවන්න: {{url}}',
  'user.email.passwordResetHtml':
    '<p>ඔබේ මුරපද යළි පිහිටුවීම් ටෝකනය: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">ඔබේ මුරපදය යළි පිහිටුවන්න</a></p>',
  'user.error.failedToProcessPasswordReset': 'මුරපද යළි පිහිටුවීම සැකසීමට අසමත් විය.',
  'user.error.passwordResetUnavailable': 'මුරපදය යළි සැකසීම ලබා ගත නොහැක.',
  'user.error.newPasswordRequired': 'නව මුරපදය අවශ්‍යයි.',
  'user.error.currentPasswordRequired': 'වත්මන් මුරපදය අවශ්‍යයි.',
  'user.error.currentPasswordIncorrect': 'වත්මන් මුරපදය වැරදිය.',
  'user.error.failedToUpdatePassword': 'මුරපදය යාවත්කාලීන කිරීමට අසමත් විය.',
  'user.error.planKeyRequired': 'planKey අවශ්‍යයි.',
  'user.error.invalidPlan': 'අවලංගු සැලැස්ම.',
  'user.error.failedToUpdateSubscription': 'දායකත්වය යාවත්කාලීන කිරීමට අසමත් විය.',
  'user.error.failedToUpdatePlan': 'සැලැස්ම යාවත්කාලීන කිරීමට අසමත් විය.',
  'user.error.twoFactorNotAvailable': 'ද්වි-සාධක සත්‍යාපනය නොමැත.',
  'user.error.twoFactorRequiresPassword':
    'මෙම ගිණුමේ ද්වි-සාධක සත්‍යාපනය සක්‍රීයයි. ඉදිරියට යාමට ඔබගේ විද්‍යුත් තැපෑල සහ මුරපදය භාවිතයෙන් පුරනය වන්න.',
  'user.error.tokenRequired': 'ටෝකනය අවශ්‍යයි.',
  'user.error.noPendingTwoFactorSetup':
    'බලාපොරොත්තු වන ද්වි-සාධක සැකසුමක් නැත. පළමුව "setup" ක්‍රියාව සමග ඇමතන්න.',
  'user.error.invalidToken': 'අවලංගු ටෝකනය.',
  'user.error.twoFactorRequired': 'ද්වි-සාධක කේතයක් අවශ්‍යයි.',
  'user.error.twoFactorNotEnabled': 'ද්වි-සාධකය සක්‍රිය නැත.',
  'user.error.invalidAction': 'අවලංගු ක්‍රියාව. "setup", "enable", හෝ "disable" භාවිතා කරන්න.',
  'user.error.twoFactorOperationFailed': 'ද්වි-සාධක මෙහෙයුම අසාර්ථක විය.',
  'user.error.oauthServerNotConfigured': 'OAuth සේවාදායකය "{{server}}" වින්‍යාස කර නැත.',
  'user.error.oauthVerificationFailed': 'OAuth සත්‍යාපනය අසාර්ථක විය.',
  'user.error.failedToCreateUser': 'පරිශීලකයා සෑදීමට අසමත් විය.',
  'user.error.oauthLoginFailed': 'OAuth පිවිසීම අසාර්ථක විය.',
  'user.error.unauthorized': 'අනවසර',
  'user.error.passwordTooLong': 'මුරපදය උපරිම වශයෙන් {{max}} අක්ෂර වලින් සමන්විත විය යුතුය.',
  'user.error.passwordTooShort': 'මුරපදය අවම වශයෙන් අක්ෂර {{min}} ක් විය යුතුය.',
  'user.error.tooManyRequests': 'උත්සාහයන් වැඩියි. කරුණාකර රැඳී සිට නැවත උත්සාහ කරන්න.',
  'user.error.webhookUnauthorized': 'අනවසර ගෙවීම් දැනුම්දීම',
  'user.error.credentialsNested':
    'මෙම පිවිසුම් අන්ත ලක්ෂ්‍යය ඉහළ මට්ටමේ අක්තපත්‍ර කියවයි, නමුත් මෙම ශරීරය ඒවා {{envelope}} යටතේ තැන්පත් කරයි. මෙම ලියුම් කවරය දිග හරින මාර්ගයට loginEndpoint සකසන්න, නැතහොත් handlers.logIn ට පෙර req.body[ {{envelope}}] ඉවත් කිරීමට mapRequest සමඟ createRequestHandler භාවිතා කරන්න.',
  'user.error.oauthStateMismatch': 'OAuth තත්ව නොගැලපීම — විය හැකි CSRF ප්‍රහාරයක්',
  'user.error.avatarTooLarge': 'අවතාර් අක්ෂර {{max}} හෝ ඊට අඩු විය යුතුය.',
  'user.error.bioTooLong': 'ජීව දත්ත පත්‍රිකාවේ අක්ෂර {{max}} හෝ ඊට අඩු විය යුතුය.',
  'user.error.noUpdatableFields': 'යාවත්කාලීන කළ හැකි ක්ෂේත්‍ර සපයා නැත.',
  'user.error.oauthDataInvalid': 'oauthData වස්තුවක් විය යුතුය.',
  'user.error.subscriptionActivationRequiresVerification':
    'දායකත්ව සක්‍රිය කිරීම රිසිට්පත් සත්‍යාපනය හරහා යා යුතුය — POST /users /:id/verify-payment/:provider භාවිතා කරන්න.',
  'user.payment.noBillingAccount': 'මෙම පරිශීලකයා සඳහා {{provider}} බිල්පත් ගිණුමක් හමු නොවීය.',
  'user.payment.portalFailed': '{{provider}} බිල්පත් ද්වාරය විවෘත කිරීමට නොහැකි විය.',
  'user.payment.portalNotSupported': '{{provider}} බිල්පත් ද්වාරයක් පිරිනමන්නේ නැත.',
  'user.payment.subscriptionOwnershipMismatch': 'මෙම දායකත්වය ඔබගේ ගිණුමට අයත් නොවේ.',
  'user.payment.transactionAlreadyClaimed':
    'මෙම මිලදී ගැනීම දැනටමත් වෙනත් ගිණුමක් සමඟ සම්බන්ධ වී ඇත.',
  'user.error.completeTargetMissing': 'completeId ලෙස සපයා ඇති id සහිත ගිණුමක් නොමැත.',
  'user.error.completeIdentityMismatch':
    'සපයන ලද පරිශීලක නාමය හෝ විද්‍යුත් තැපෑල completeId ගිණුම හඳුනා නොගනී.',
  'user.error.completeNotOwned':
    'completeId ගිණුම OAuth හරහා පුරනය වේ; එහි අක්තපත්‍ර මෙහි සපයා නොමැත.',
  'user.error.identityRequired':
    'ගිණුම හඳුනා ගැනීමට ප්‍රතිපාදනයට පරිශීලක නාමයක් හෝ විද්‍යුත් තැපෑලක් අවශ්‍ය වේ.',
  'user.error.usernameEmailConflict':
    'පරිශීලක නාමය සහ විද්‍යුත් තැපෑල පවතින වෙනස් ගිණුම් දෙකකට අයත් වේ.',
  'user.error.oauthEmailCollision':
    'මෙම විද්‍යුත් තැපෑල සඳහා දැනටමත් ගිණුමක් පවතී. කරුණාකර ඔබගේ මුල් ක්‍රමය සමඟ පුරනය වී, පසුව ඔබගේ ගිණුම් සැකසුම් වලින් මෙම සැපයුම්කරු සම්බන්ධ කරන්න.',
  'user.error.passwordPolicy': 'මුරපදය ආරක්ෂක අවශ්‍යතා සපුරාලන්නේ නැත.',
  'user.error.tooManyAttempts': 'අසාර්ථක උත්සාහයන් බොහෝය. පසුව නැවත උත්සාහ කරන්න.',
}
