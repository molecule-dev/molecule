import type { UserTranslations } from './types.js'

/** User translations for Greek. */
export const el: UserTranslations = {
  'user.error.badRequest': 'Κακό αίτημα.',
  'user.error.notFound': 'Δεν βρέθηκε.',
  'user.error.failedToCreateSession': 'Αποτυχία δημιουργίας συνεδρίας.',
  'user.error.usernameRequired': 'Απαιτείται όνομα χρήστη.',
  'user.error.passwordRequired': 'Απαιτείται κωδικός πρόσβασης.',
  'user.error.emailInvalid': 'Μη έγκυρο email.',
  'user.error.usernameUnavailable': 'Το όνομα χρήστη δεν είναι διαθέσιμο.',
  'user.error.emailAlreadyRegistered': 'Το email έχει ήδη εγγραφεί.',
  'user.error.failedToHashPassword': 'Αποτυχία κατακερματισμού κωδικού.',
  'user.error.invalidCredentials': 'Μη έγκυρα διαπιστευτήρια.',
  'user.error.invalidTwoFactorToken': 'Μη έγκυρο token δύο παραγόντων.',
  'user.error.twoFactorVerificationUnavailable': 'Η επαλήθευση δύο παραγόντων δεν είναι διαθέσιμη.',
  'user.error.loginFailed': 'Η σύνδεση απέτυχε.',
  'user.notification.newLogin': 'Νέα Σύνδεση',
  'user.notification.newLoginBody': 'Νέα σύνδεση από {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Το όνομα χρήστη δεν μπορεί να είναι κενό.',
  'user.error.usernameInvalid':
    'Το όνομα χρήστη μπορεί να περιέχει μόνο γράμματα, αριθμούς, τελείες, παύλες και κάτω παύλες.',
  'user.error.bodyNestedUnderUser':
    'Αυτό το σώμα τοποθετεί τα πεδία του κάτω από το "user"· στείλτε όνομα χρήστη, email και κωδικό πρόσβασης στο ανώτατο επίπεδο.',
  'user.error.failedToUpdateUser': 'Αποτυχία ενημέρωσης χρήστη.',
  'user.error.failedToDeleteUser': 'Αποτυχία διαγραφής χρήστη.',
  'user.error.failedToReadUser': 'Αποτυχία ανάγνωσης χρήστη.',
  'user.error.emailRequired': 'Απαιτείται email.',
  'user.email.passwordResetSubject': '{{appName}} - Επαναφορά Κωδικού',
  'user.email.passwordResetText': 'Το token επαναφοράς κωδικού σας είναι: {{token}}',
  'user.email.passwordResetLink': 'Επαναφέρετε τον κωδικό σας στο: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Το token επαναφοράς κωδικού σας είναι: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Επαναφέρετε τον κωδικό σας</a></p>',
  'user.error.failedToProcessPasswordReset': 'Αποτυχία επεξεργασίας επαναφοράς κωδικού.',
  'user.error.passwordResetUnavailable': 'Η επαναφορά κωδικού πρόσβασης δεν είναι διαθέσιμη.',
  'user.error.newPasswordRequired': 'Απαιτείται νέος κωδικός.',
  'user.error.currentPasswordRequired': 'Απαιτείται τρέχων κωδικός.',
  'user.error.currentPasswordIncorrect': 'Ο τρέχων κωδικός είναι λανθασμένος.',
  'user.error.failedToUpdatePassword': 'Αποτυχία ενημέρωσης κωδικού.',
  'user.error.planKeyRequired': 'Απαιτείται planKey.',
  'user.error.invalidPlan': 'Μη έγκυρο πλάνο.',
  'user.error.failedToUpdateSubscription': 'Αποτυχία ενημέρωσης συνδρομής.',
  'user.error.failedToUpdatePlan': 'Αποτυχία ενημέρωσης πλάνου.',
  'user.error.twoFactorNotAvailable': 'Η πιστοποίηση δύο παραγόντων δεν είναι διαθέσιμη.',
  'user.error.twoFactorRequiresPassword':
    'Η πιστοποίηση δύο παραγόντων είναι ενεργοποιημένη σε αυτόν τον λογαριασμό. Συνδεθείτε με το email και τον κωδικό πρόσβασής σας για να συνεχίσετε.',
  'user.error.tokenRequired': 'Απαιτείται token.',
  'user.error.noPendingTwoFactorSetup':
    'Δεν υπάρχει εκκρεμής ρύθμιση δύο παραγόντων. Καλέστε πρώτα με ενέργεια "setup".',
  'user.error.invalidToken': 'Μη έγκυρο token.',
  'user.error.twoFactorRequired': 'Απαιτείται κωδικός δύο παραγόντων.',
  'user.error.twoFactorNotEnabled': 'Οι δύο παράγοντες δεν είναι ενεργοποιημένοι.',
  'user.error.invalidAction': 'Μη έγκυρη ενέργεια. Χρησιμοποιήστε "setup", "enable" ή "disable".',
  'user.error.twoFactorOperationFailed': 'Η λειτουργία δύο παραγόντων απέτυχε.',
  'user.error.oauthServerNotConfigured': 'Ο διακομιστής OAuth "{{server}}" δεν έχει ρυθμιστεί.',
  'user.error.oauthVerificationFailed': 'Η επαλήθευση OAuth απέτυχε.',
  'user.error.failedToCreateUser': 'Αποτυχία δημιουργίας χρήστη.',
  'user.error.oauthLoginFailed': 'Η σύνδεση OAuth απέτυχε.',
  'user.error.unauthorized': 'Ανεξουσιοδότητος',
  'user.error.passwordTooLong': 'Ο κωδικός πρόσβασης πρέπει να έχει το πολύ {{max}} χαρακτήρες',
  'user.error.passwordTooShort':
    'Ο κωδικός πρόσβασης πρέπει να έχει τουλάχιστον {{min}} χαρακτήρες',
  'user.error.tooManyRequests':
    'Πάρα πολλές προσπάθειες. Παρακαλώ περιμένετε και προσπαθήστε ξανά.',
  'user.error.webhookUnauthorized': 'Ειδοποίηση μη εξουσιοδοτημένης πληρωμής',
  'user.error.credentialsNested':
    'Αυτό το τελικό σημείο σύνδεσης διαβάζει τα διαπιστευτήρια στο ανώτατο επίπεδο, αλλά αυτό το σώμα τα ενσωματώνει κάτω από {{envelope}}. Ορίστε το loginEndpoint στη διαδρομή που ξετυλίγει αυτόν τον φάκελο ή χρησιμοποιήστε το createRequestHandler με το mapRequest για να ξετυλίξετε το req.body[ {{envelope}}] πριν από το handlers.logIn.',
  'user.error.oauthStateMismatch': 'Αναντιστοιχία κατάστασης OAuth — πιθανή επίθεση CSRF',
  'user.error.avatarTooLarge': 'Το avatar πρέπει να έχει {{max}} ή λιγότερους χαρακτήρες.',
  'user.error.bioTooLong': 'Το βιογραφικό πρέπει να έχει {{max}} ή λιγότερους χαρακτήρες.',
  'user.error.noUpdatableFields': 'Δεν δόθηκαν πεδία με δυνατότητα ενημέρωσης.',
  'user.error.oauthDataInvalid': 'Το oauthData πρέπει να είναι ένα αντικείμενο.',
  'user.error.subscriptionActivationRequiresVerification':
    'Η ενεργοποίηση της συνδρομής πρέπει να περάσει από επαλήθευση απόδειξης — χρησιμοποιήστε την εντολή POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Δεν βρέθηκε λογαριασμός χρέωσης {{provider}} για αυτόν τον χρήστη.',
  'user.payment.portalFailed': 'Δεν ήταν δυνατό το άνοιγμα της πύλης χρέωσης {{provider}} .',
  'user.payment.portalNotSupported': 'Ο πάροχος {{provider}} δεν προσφέρει πύλη χρέωσης.',
  'user.payment.subscriptionOwnershipMismatch': 'Αυτή η συνδρομή δεν ανήκει στον λογαριασμό σας.',
  'user.payment.transactionAlreadyClaimed':
    'Αυτή η αγορά είναι ήδη συσχετισμένη με έναν άλλο λογαριασμό.',
  'user.error.completeTargetMissing':
    'Δεν υπάρχει λογαριασμός με το αναγνωριστικό που παρέχεται ως completeId.',
  'user.error.completeIdentityMismatch':
    'Το όνομα χρήστη ή η διεύθυνση ηλεκτρονικού ταχυδρομείου που παρέχεται δεν προσδιορίζει τον λογαριασμό completeId.',
  'user.error.completeNotOwned':
    'Ο λογαριασμός completeId συνδέεται μέσω OAuth. Τα διαπιστευτήριά του δεν παρέχονται εδώ.',
  'user.error.identityRequired':
    'Η παροχή απαιτεί ένα όνομα χρήστη ή μια διεύθυνση ηλεκτρονικού ταχυδρομείου για την αναγνώριση του λογαριασμού.',
  'user.error.usernameEmailConflict':
    'Το όνομα χρήστη και το email ανήκουν σε δύο διαφορετικούς υπάρχοντες λογαριασμούς.',
  'user.error.oauthEmailCollision':
    'Υπάρχει ήδη λογαριασμός για αυτό το μήνυμα ηλεκτρονικού ταχυδρομείου. Συνδεθείτε με την αρχική σας μέθοδο και, στη συνέχεια, συνδέστε αυτόν τον πάροχο από τις ρυθμίσεις του λογαριασμού σας.',
  'user.error.passwordPolicy': 'Ο κωδικός πρόσβασης δεν πληροί τις απαιτήσεις ασφαλείας.',
  'user.error.tooManyAttempts': 'Πάρα πολλές αποτυχημένες προσπάθειες. Δοκιμάστε ξανά αργότερα.',
}
