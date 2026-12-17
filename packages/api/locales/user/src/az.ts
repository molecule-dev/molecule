import type { UserTranslations } from './types.js'

/** User translations for Azerbaijani. */
export const az: UserTranslations = {
  'user.error.badRequest': 'Yanlış sorğu.',
  'user.error.notFound': 'Tapılmadı.',
  'user.error.failedToCreateSession': 'Sessiya yaradıla bilmədi.',
  'user.error.usernameRequired': 'İstifadəçi adı tələb olunur.',
  'user.error.passwordRequired': 'Parol tələb olunur.',
  'user.error.emailInvalid': 'E-poçt yanlışdır.',
  'user.error.usernameUnavailable': 'İstifadəçi adı mövcud deyil.',
  'user.error.emailAlreadyRegistered': 'E-poçt artıq qeydiyyatdan keçib.',
  'user.error.failedToHashPassword': 'Parolun heşlənməsi uğursuz oldu.',
  'user.error.invalidCredentials': 'Yanlış etimadnamələr.',
  'user.error.invalidTwoFactorToken': 'Yanlış iki faktorlu token.',
  'user.error.twoFactorVerificationUnavailable': 'İki faktorlu doğrulama əlçatmazdır.',
  'user.error.loginFailed': 'Giriş uğursuz oldu.',
  'user.notification.newLogin': 'Yeni Giriş',
  'user.notification.newLoginBody': '{{deviceName}} cihazından yeni giriş.',
  'user.error.usernameCannotBeEmpty': 'İstifadəçi adı boş ola bilməz.',
  'user.error.usernameInvalid':
    'İstifadəçi adı yalnız hərflər, rəqəmlər, nöqtələr, defislər və alt xətlərdən ibarət ola bilər.',
  'user.error.bodyNestedUnderUser':
    'Bu sorğu sahələrini "user" altında yerləşdirir; istifadəçi adı, e-poçt və şifrəni yuxarı səviyyədə göndərin.',
  'user.error.failedToUpdateUser': 'İstifadəçi yenilənə bilmədi.',
  'user.error.failedToDeleteUser': 'İstifadəçi silinə bilmədi.',
  'user.error.failedToReadUser': 'İstifadəçi oxuna bilmədi.',
  'user.error.emailRequired': 'E-poçt tələb olunur.',
  'user.email.passwordResetSubject': '{{appName}} - Parol Sıfırlama',
  'user.email.passwordResetText': 'Parol sıfırlama tokeniniz: {{token}}',
  'user.email.passwordResetLink': 'Parolunuzu burada sıfırlayın: {{url}}',
  'user.email.passwordResetHtml': '<p>Parol sıfırlama tokeniniz: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Parolunuzu sıfırlayın</a></p>',
  'user.error.failedToProcessPasswordReset': 'Parol sıfırlama əməliyyatı uğursuz oldu.',
  'user.error.passwordResetUnavailable': 'Parolun sıfırlanması mövcud deyil.',
  'user.error.newPasswordRequired': 'Yeni parol tələb olunur.',
  'user.error.currentPasswordRequired': 'Cari parol tələb olunur.',
  'user.error.currentPasswordIncorrect': 'Cari parol yanlışdır.',
  'user.error.failedToUpdatePassword': 'Parol yenilənə bilmədi.',
  'user.error.planKeyRequired': 'planKey tələb olunur.',
  'user.error.invalidPlan': 'Yanlış plan.',
  'user.error.failedToUpdateSubscription': 'Abunəlik yenilənə bilmədi.',
  'user.error.failedToUpdatePlan': 'Plan yenilənə bilmədi.',
  'user.error.twoFactorNotAvailable': 'İki faktorlu autentifikasiya mövcud deyil.',
  'user.error.twoFactorRequiresPassword':
    'Bu hesabda iki faktorlu autentifikasiya aktivdir. Davam etmək üçün e-poçt və şifrənizlə daxil olun.',
  'user.error.tokenRequired': 'Token tələb olunur.',
  'user.error.noPendingTwoFactorSetup':
    'Gözləyən iki faktorlu quraşdırma yoxdur. Əvvəlcə "setup" ilə çağırın.',
  'user.error.invalidToken': 'Yanlış token.',
  'user.error.twoFactorRequired': 'İki faktorlu kod tələb olunur.',
  'user.error.twoFactorNotEnabled': 'İki faktorlu aktiv deyil.',
  'user.error.invalidAction': 'Yanlış əməliyyat. "setup", "enable" və ya "disable" istifadə edin.',
  'user.error.twoFactorOperationFailed': 'İki faktorlu əməliyyat uğursuz oldu.',
  'user.error.oauthServerNotConfigured': 'OAuth serveri "{{server}}" konfiqurasiya edilməyib.',
  'user.error.oauthVerificationFailed': 'OAuth doğrulaması uğursuz oldu.',
  'user.error.failedToCreateUser': 'İstifadəçi yaradıla bilmədi.',
  'user.error.oauthLoginFailed': 'OAuth girişi uğursuz oldu.',
  'user.error.unauthorized': 'İcazəsiz',
  'user.error.passwordTooLong': 'Şifrə maksimum {{max}} simvoldan ibarət olmalıdır',
  'user.error.passwordTooShort': 'Şifrə ən azı {{min}} simvoldan ibarət olmalıdır',
  'user.error.tooManyRequests':
    'Həddindən artıq cəhd. Zəhmət olmasa, gözləyin və yenidən cəhd edin.',
  'user.error.webhookUnauthorized': 'İcazəsiz ödəniş bildirişi',
  'user.error.credentialsNested':
    'Bu giriş nöqtəsi etimadnamələri ən yuxarı səviyyədə oxuyur, lakin bu gövdə onları {{envelope}} altında yerləşdirir. Bu zərfi açan marşruta loginEndpoint təyin edin və ya handlers.logIn-dən əvvəl req.body[ {{envelope}}]-ni açmaq üçün mapRequest ilə createRequestHandler istifadə edin.',
  'user.error.oauthStateMismatch': 'OAuth vəziyyət uyğunsuzluğu — mümkün CSRF hücumu',
  'user.error.avatarTooLarge': 'Avatar {{max}} və ya daha az simvoldan ibarət olmalıdır.',
  'user.error.bioTooLong': 'Bio {{max}} və ya daha az simvoldan ibarət olmalıdır.',
  'user.error.noUpdatableFields': 'Yenilənə bilən sahələr təmin edilməyib.',
  'user.error.oauthDataInvalid': 'oauthData obyekt olmalıdır.',
  'user.error.subscriptionActivationRequiresVerification':
    'Abunə aktivləşdirilməsi qəbz təsdiqindən keçməlidir — POST /users /:id/verify-payment/:provider istifadə edin.',
  'user.payment.noBillingAccount': 'Bu istifadəçi üçün {{provider}} ödəniş hesabı tapılmadı.',
  'user.payment.portalFailed': '{{provider}} ödəniş portalını açmaq mümkün olmadı.',
  'user.payment.portalNotSupported': '{{provider}} ödəniş portalı təklif etmir.',
  'user.payment.subscriptionOwnershipMismatch': 'Bu abunəlik hesabınıza aid deyil.',
  'user.payment.transactionAlreadyClaimed': 'Bu alış artıq başqa bir hesabla əlaqələndirilib.',
  'user.error.completeTargetMissing':
    'completeId olaraq təqdim edilən identifikatorla heç bir hesab mövcud deyil.',
  'user.error.completeIdentityMismatch':
    'Təqdim edilən istifadəçi adı və ya e-poçt tam ID hesabını müəyyən etmir.',
  'user.error.completeNotOwned':
    'completeId hesabı OAuth vasitəsilə daxil olur; onun etimadnaməsi burada təmin edilmir.',
  'user.error.identityRequired':
    'Hesabı müəyyən etmək üçün təminat istifadəçi adı və ya e-poçt tələb edir.',
  'user.error.usernameEmailConflict':
    'İstifadəçi adı və e-poçt iki fərqli mövcud hesaba məxsusdur.',
  'user.error.oauthEmailCollision':
    'Bu e-poçt üçün artıq hesab mövcuddur. Zəhmət olmasa, orijinal metodunuzla daxil olun, sonra bu provayderi hesab parametrlərinizdən əlaqələndirin.',
  'user.error.passwordPolicy': 'Şifrə təhlükəsizlik tələblərinə cavab vermir.',
  'user.error.tooManyAttempts': 'Həddindən artıq uğursuz cəhd. Daha sonra yenidən cəhd edin.',
}
