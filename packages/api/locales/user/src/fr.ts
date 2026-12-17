import type { UserTranslations } from './types.js'

/** User translations for French. */
export const fr: UserTranslations = {
  'user.error.badRequest': 'Requête incorrecte.',
  'user.error.notFound': 'Non trouvé.',
  'user.error.failedToCreateSession': 'Impossible de créer la session.',
  'user.error.usernameRequired': "Un nom d'utilisateur est requis.",
  'user.error.passwordRequired': 'Un mot de passe est requis.',
  'user.error.emailInvalid': "L'adresse e-mail est invalide.",
  'user.error.usernameUnavailable': "Le nom d'utilisateur n'est pas disponible.",
  'user.error.emailAlreadyRegistered': "L'adresse e-mail est déjà enregistrée.",
  'user.error.failedToHashPassword': 'Impossible de hacher le mot de passe.',
  'user.error.invalidCredentials': 'Identifiants invalides.',
  'user.error.invalidTwoFactorToken': 'Jeton à deux facteurs invalide.',
  'user.error.twoFactorVerificationUnavailable': 'Vérification à deux facteurs indisponible.',
  'user.error.loginFailed': 'La connexion a échoué.',
  'user.notification.newLogin': 'Nouvelle connexion',
  'user.notification.newLoginBody': 'Nouvelle connexion depuis {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': "Le nom d'utilisateur ne peut pas être vide.",
  'user.error.usernameInvalid':
    "Le nom d'utilisateur ne peut contenir que des lettres, des chiffres, des points, des tirets et des tirets bas.",
  'user.error.bodyNestedUnderUser':
    'Ce corps imbrique ses champs sous "user" ; envoyez le nom d\'utilisateur, l\'e-mail et le mot de passe au niveau supérieur.',
  'user.error.failedToUpdateUser': "Impossible de mettre à jour l'utilisateur.",
  'user.error.failedToDeleteUser': "Impossible de supprimer l'utilisateur.",
  'user.error.failedToReadUser': "Impossible de lire l'utilisateur.",
  'user.error.emailRequired': 'Une adresse e-mail est requise.',
  'user.email.passwordResetSubject': '{{appName}} - Réinitialisation du mot de passe',
  'user.email.passwordResetText': 'Votre jeton de réinitialisation de mot de passe est : {{token}}',
  'user.email.passwordResetLink': 'Réinitialisez votre mot de passe à : {{url}}',
  'user.email.passwordResetHtml':
    '<p>Votre jeton de réinitialisation de mot de passe est : <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink':
    '<p><a href="{{url}}">Réinitialisez votre mot de passe</a></p>',
  'user.error.failedToProcessPasswordReset':
    'Impossible de traiter la réinitialisation du mot de passe.',
  'user.error.passwordResetUnavailable':
    "La réinitialisation du mot de passe n'est pas disponible.",
  'user.error.newPasswordRequired': 'Un nouveau mot de passe est requis.',
  'user.error.currentPasswordRequired': 'Le mot de passe actuel est requis.',
  'user.error.currentPasswordIncorrect': 'Le mot de passe actuel est incorrect.',
  'user.error.failedToUpdatePassword': 'Impossible de mettre à jour le mot de passe.',
  'user.error.planKeyRequired': 'planKey est requis.',
  'user.error.invalidPlan': 'Plan invalide.',
  'user.error.failedToUpdateSubscription': "Impossible de mettre à jour l'abonnement.",
  'user.error.failedToUpdatePlan': 'Impossible de mettre à jour le plan.',
  'user.error.twoFactorNotAvailable': "L'authentification à deux facteurs n'est pas disponible.",
  'user.error.twoFactorRequiresPassword':
    "L'authentification à deux facteurs est activée sur ce compte. Connectez-vous avec votre e-mail et votre mot de passe pour continuer.",
  'user.error.tokenRequired': 'Un jeton est requis.',
  'user.error.noPendingTwoFactorSetup':
    'Aucune configuration à deux facteurs en attente. Appelez d\'abord avec l\'action "setup".',
  'user.error.invalidToken': 'Jeton invalide.',
  'user.error.twoFactorRequired': 'Un code à deux facteurs est requis.',
  'user.error.twoFactorNotEnabled': "L'authentification à deux facteurs n'est pas activée.",
  'user.error.invalidAction': 'Action invalide. Utilisez "setup", "enable" ou "disable".',
  'user.error.twoFactorOperationFailed': "L'opération à deux facteurs a échoué.",
  'user.error.oauthServerNotConfigured': 'Le serveur OAuth "{{server}}" n\'est pas configuré.',
  'user.error.oauthVerificationFailed': 'La vérification OAuth a échoué.',
  'user.error.failedToCreateUser': "Impossible de créer l'utilisateur.",
  'user.error.oauthLoginFailed': 'La connexion OAuth a échoué.',
  'user.error.unauthorized': 'Non autorisé',
  'user.error.passwordTooLong': 'Le mot de passe doit contenir au maximum {{max}} caractères',
  'user.error.passwordTooShort': 'Le mot de passe doit contenir au moins {{min}} caractères',
  'user.error.tooManyRequests': 'Trop de tentatives. Veuillez patienter et réessayer.',
  'user.error.webhookUnauthorized': 'Notification de paiement non autorisé',
  'user.error.credentialsNested':
    "Ce point de terminaison de connexion lit les informations d'identification au niveau supérieur, mais ce corps les imbrique sous {{envelope}}. Définissez loginEndpoint sur la route qui déballe cette enveloppe, ou utilisez createRequestHandler avec mapRequest pour déballer req.body[ {{envelope}}] avant handlers.logIn.",
  'user.error.oauthStateMismatch': "Incohérence d'état OAuth — attaque CSRF possible",
  'user.error.avatarTooLarge': "L'avatar doit comporter {{max}} caractères ou moins.",
  'user.error.bioTooLong': 'La bio doit contenir {{max}} caractères ou moins.',
  'user.error.noUpdatableFields': "Aucun champ modifiable n'a été fourni.",
  'user.error.oauthDataInvalid': 'oauthData doit être un objet.',
  'user.error.subscriptionActivationRequiresVerification':
    "L'activation de l'abonnement doit passer par une vérification du reçu — utilisez POST /users /:id/verify-payment/:provider.",
  'user.payment.noBillingAccount':
    "Aucun compte de facturation {{provider}} n'a été trouvé pour cet utilisateur.",
  'user.payment.portalFailed': "Impossible d'ouvrir le portail de facturation {{provider}} .",
  'user.payment.portalNotSupported': '{{provider}} ne propose pas de portail de facturation.',
  'user.payment.subscriptionOwnershipMismatch': "Cet abonnement n'est pas associé à votre compte.",
  'user.payment.transactionAlreadyClaimed': 'Cet achat est déjà associé à un autre compte.',
  'user.error.completeTargetMissing':
    "Aucun compte n'existe avec l'identifiant fourni comme completeId.",
  'user.error.completeIdentityMismatch':
    "Le nom d'utilisateur ou l'adresse électronique fournis ne permettent pas d'identifier le compte completeId.",
  'user.error.completeNotOwned':
    'Le compte completeId se connecte via OAuth ; ses identifiants ne sont pas fournis ici.',
  'user.error.identityRequired':
    "Le provisionnement nécessite un nom d'utilisateur ou une adresse e-mail pour identifier le compte.",
  'user.error.usernameEmailConflict':
    "Le nom d'utilisateur et l'adresse e-mail appartiennent à deux comptes existants différents.",
  'user.error.oauthEmailCollision':
    'Un compte existe déjà pour cette adresse e-mail. Veuillez vous connecter avec votre méthode habituelle, puis associer ce fournisseur dans les paramètres de votre compte.',
  'user.error.passwordPolicy': 'Le mot de passe ne répond pas aux exigences de sécurité.',
  'user.error.tooManyAttempts': 'Trop de tentatives infructueuses. Veuillez réessayer plus tard.',
}
