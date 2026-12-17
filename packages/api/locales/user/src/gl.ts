import type { UserTranslations } from './types.js'

/** User translations for Galician. */
export const gl: UserTranslations = {
  'user.error.badRequest': 'Solicitude incorrecta.',
  'user.error.notFound': 'Non atopado.',
  'user.error.failedToCreateSession': 'Non se puido crear a sesión.',
  'user.error.usernameRequired': 'Requírese un nome de usuario.',
  'user.error.passwordRequired': 'Requírese un contrasinal.',
  'user.error.emailInvalid': 'O correo electrónico non é válido.',
  'user.error.usernameUnavailable': 'O nome de usuario non está dispoñible.',
  'user.error.emailAlreadyRegistered': 'O correo electrónico xa está rexistrado.',
  'user.error.failedToHashPassword': 'Non se puido cifrar o contrasinal.',
  'user.error.invalidCredentials': 'Credenciais non válidas.',
  'user.error.invalidTwoFactorToken': 'Token de dobre factor non válido.',
  'user.error.twoFactorVerificationUnavailable': 'Verificación de dobre factor non dispoñible.',
  'user.error.loginFailed': 'O inicio de sesión fallou.',
  'user.notification.newLogin': 'Novo inicio de sesión',
  'user.notification.newLoginBody': 'Novo inicio de sesión desde {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'O nome de usuario non pode estar baleiro.',
  'user.error.usernameInvalid':
    'O nome de usuario só pode conter letras, números, puntos, guións e guións baixos.',
  'user.error.bodyNestedUnderUser':
    'Este corpo aniña os seus campos baixo "user"; envía o nome de usuario, o correo e o contrasinal no nivel superior.',
  'user.error.failedToUpdateUser': 'Non se puido actualizar o usuario.',
  'user.error.failedToDeleteUser': 'Non se puido eliminar o usuario.',
  'user.error.failedToReadUser': 'Non se puido ler o usuario.',
  'user.error.emailRequired': 'Requírese un correo electrónico.',
  'user.email.passwordResetSubject': '{{appName}} - Restablecemento de contrasinal',
  'user.email.passwordResetText': 'O seu token de restablecemento de contrasinal é: {{token}}',
  'user.email.passwordResetLink': 'Restableza o seu contrasinal en: {{url}}',
  'user.email.passwordResetHtml':
    '<p>O seu token de restablecemento de contrasinal é: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Restableza o seu contrasinal</a></p>',
  'user.error.failedToProcessPasswordReset':
    'Non se puido procesar o restablecemento de contrasinal.',
  'user.error.passwordResetUnavailable': 'O restablecemento do contrasinal non está dispoñible.',
  'user.error.newPasswordRequired': 'Requírese un contrasinal novo.',
  'user.error.currentPasswordRequired': 'Requírese o contrasinal actual.',
  'user.error.currentPasswordIncorrect': 'O contrasinal actual é incorrecto.',
  'user.error.failedToUpdatePassword': 'Non se puido actualizar o contrasinal.',
  'user.error.planKeyRequired': 'Requírese planKey.',
  'user.error.invalidPlan': 'Plan non válido.',
  'user.error.failedToUpdateSubscription': 'Non se puido actualizar a subscrición.',
  'user.error.failedToUpdatePlan': 'Non se puido actualizar o plan.',
  'user.error.twoFactorNotAvailable': 'A autenticación de dobre factor non está dispoñible.',
  'user.error.twoFactorRequiresPassword':
    'A autenticación de dobre factor está activada nesta conta. Inicia sesión co teu correo electrónico e contrasinal para continuar.',
  'user.error.tokenRequired': 'Requírese un token.',
  'user.error.noPendingTwoFactorSetup':
    'Non hai configuración de dobre factor pendente. Chame primeiro coa acción "setup".',
  'user.error.invalidToken': 'Token non válido.',
  'user.error.twoFactorRequired': 'Requírese un código de dobre factor.',
  'user.error.twoFactorNotEnabled': 'O dobre factor non está activado.',
  'user.error.invalidAction': 'Acción non válida. Use "setup", "enable" ou "disable".',
  'user.error.twoFactorOperationFailed': 'A operación de dobre factor fallou.',
  'user.error.oauthServerNotConfigured': 'O servidor OAuth "{{server}}" non está configurado.',
  'user.error.oauthVerificationFailed': 'A verificación OAuth fallou.',
  'user.error.failedToCreateUser': 'Non se puido crear o usuario.',
  'user.error.oauthLoginFailed': 'O inicio de sesión OAuth fallou.',
  'user.error.unauthorized': 'Non autorizado',
  'user.error.passwordTooLong': 'O contrasinal debe ter como máximo {{max}} caracteres',
  'user.error.passwordTooShort': 'O contrasinal debe ter polo menos {{min}} caracteres',
  'user.error.tooManyRequests': 'Demasiados intentos. Agarde e inténteo de novo.',
  'user.error.webhookUnauthorized': 'Notificación de pagamento non autorizado',
  'user.error.credentialsNested':
    'Este punto final de inicio de sesión le as credenciais no nivel superior, pero este corpo aniñaas en {{envelope}}. Define loginEndpoint na ruta que desembalaxe este sobre ou usa createRequestHandler con mapRequest para desembalaxe req.body[ {{envelope}}] antes de handlers.logIn.',
  'user.error.oauthStateMismatch': 'Discordancia do estado de OAuth: posible ataque CSRF',
  'user.error.avatarTooLarge': 'O avatar debe ter {{max}} caracteres ou menos.',
  'user.error.bioTooLong': 'A biografía debe ter {{max}} caracteres ou menos.',
  'user.error.noUpdatableFields': 'Non se proporcionaron campos actualizables.',
  'user.error.oauthDataInvalid': 'oauthData debe ser un obxecto.',
  'user.error.subscriptionActivationRequiresVerification':
    'A activación da subscrición debe pasar pola verificación do recibo; use POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Non se atopou ningunha conta de facturación {{provider}} para este usuario.',
  'user.payment.portalFailed': 'Non se puido abrir o portal de facturación de {{provider}} .',
  'user.payment.portalNotSupported': '{{provider}} non ofrece un portal de facturación.',
  'user.payment.subscriptionOwnershipMismatch': 'Esta subscrición non pertence á túa conta.',
  'user.payment.transactionAlreadyClaimed': 'Esta compra xa está asociada a outra conta.',
  'user.error.completeTargetMissing':
    'Non existe ningunha conta co ID proporcionado como completeId.',
  'user.error.completeIdentityMismatch':
    'O nome de usuario ou correo electrónico proporcionado non identifica a conta completeId.',
  'user.error.completeNotOwned':
    'A conta completeId inicia sesión a través de OAuth; as súas credenciais non se fornecen aquí.',
  'user.error.identityRequired':
    'O aprovisionamento require un nome de usuario ou un correo electrónico para identificar a conta.',
  'user.error.usernameEmailConflict':
    'O nome de usuario e o correo electrónico pertencen a dúas contas existentes diferentes.',
  'user.error.oauthEmailCollision':
    'Xa existe unha conta para este correo electrónico. Inicia sesión co teu método orixinal e, a seguir, vincula este provedor desde a configuración da túa conta.',
  'user.error.passwordPolicy': 'O contrasinal non cumpre os requisitos de seguranza.',
  'user.error.tooManyAttempts': 'Demasiados intentos fallidos. Téntao de novo máis tarde.',
}
