import type { UserTranslations } from './types.js'

/** User translations for Malay. */
export const ms: UserTranslations = {
  'user.error.badRequest': 'Permintaan tidak sah.',
  'user.error.notFound': 'Tidak dijumpai.',
  'user.error.failedToCreateSession': 'Gagal mencipta sesi.',
  'user.error.usernameRequired': 'Nama pengguna diperlukan.',
  'user.error.passwordRequired': 'Kata laluan diperlukan.',
  'user.error.emailInvalid': 'Emel tidak sah.',
  'user.error.usernameUnavailable': 'Nama pengguna tidak tersedia.',
  'user.error.emailAlreadyRegistered': 'Emel sudah didaftarkan.',
  'user.error.failedToHashPassword': 'Gagal meng-hash kata laluan.',
  'user.error.invalidCredentials': 'Kelayakan tidak sah.',
  'user.error.invalidTwoFactorToken': 'Token two-factor tidak sah.',
  'user.error.twoFactorVerificationUnavailable': 'Pengesahan two-factor tidak tersedia.',
  'user.error.loginFailed': 'Log masuk gagal.',
  'user.notification.newLogin': 'Log Masuk Baharu',
  'user.notification.newLoginBody': 'Log masuk baharu dari {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Nama pengguna tidak boleh kosong.',
  'user.error.usernameInvalid':
    'Nama pengguna hanya boleh mengandungi huruf, nombor, titik, sempang dan garis bawah.',
  'user.error.bodyNestedUnderUser':
    'Badan ini meletakkan medannya di bawah "user"; hantar nama pengguna, e-mel dan kata laluan pada peringkat teratas.',
  'user.error.failedToUpdateUser': 'Gagal mengemas kini pengguna.',
  'user.error.failedToDeleteUser': 'Gagal memadamkan pengguna.',
  'user.error.failedToReadUser': 'Gagal membaca pengguna.',
  'user.error.emailRequired': 'Emel diperlukan.',
  'user.email.passwordResetSubject': '{{appName}} - Tetapan Semula Kata Laluan',
  'user.email.passwordResetText': 'Token tetapan semula kata laluan anda ialah: {{token}}',
  'user.email.passwordResetLink': 'Tetapkan semula kata laluan anda di: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Token tetapan semula kata laluan anda ialah: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink':
    '<p><a href="{{url}}">Tetapkan semula kata laluan anda</a></p>',
  'user.error.failedToProcessPasswordReset': 'Gagal memproses tetapan semula kata laluan.',
  'user.error.passwordResetUnavailable': 'Tetapan semula kata laluan tidak tersedia.',
  'user.error.newPasswordRequired': 'Kata laluan baharu diperlukan.',
  'user.error.currentPasswordRequired': 'Kata laluan semasa diperlukan.',
  'user.error.currentPasswordIncorrect': 'Kata laluan semasa tidak betul.',
  'user.error.failedToUpdatePassword': 'Gagal mengemas kini kata laluan.',
  'user.error.planKeyRequired': 'planKey diperlukan.',
  'user.error.invalidPlan': 'Pelan tidak sah.',
  'user.error.failedToUpdateSubscription': 'Gagal mengemas kini langganan.',
  'user.error.failedToUpdatePlan': 'Gagal mengemas kini pelan.',
  'user.error.twoFactorNotAvailable': 'Pengesahan two-factor tidak tersedia.',
  'user.error.twoFactorRequiresPassword':
    'Pengesahan two-factor diaktifkan pada akaun ini. Log masuk dengan e-mel dan kata laluan anda untuk meneruskan.',
  'user.error.tokenRequired': 'Token diperlukan.',
  'user.error.noPendingTwoFactorSetup':
    'Tiada persediaan two-factor yang menunggu. Panggil dengan action "setup" dahulu.',
  'user.error.invalidToken': 'Token tidak sah.',
  'user.error.twoFactorRequired': 'Kod two-factor diperlukan.',
  'user.error.twoFactorNotEnabled': 'Two-factor tidak diaktifkan.',
  'user.error.invalidAction': 'Action tidak sah. Gunakan "setup", "enable", atau "disable".',
  'user.error.twoFactorOperationFailed': 'Operasi two-factor gagal.',
  'user.error.oauthServerNotConfigured': 'OAuth server "{{server}}" tidak dikonfigurasi.',
  'user.error.oauthVerificationFailed': 'Pengesahan OAuth gagal.',
  'user.error.failedToCreateUser': 'Gagal mencipta pengguna.',
  'user.error.oauthLoginFailed': 'Log masuk OAuth gagal.',
  'user.error.unauthorized': 'Tidak dibenarkan',
  'user.error.passwordTooLong': 'Kata laluan mesti paling banyak {{max}} aksara',
  'user.error.passwordTooShort': 'Kata laluan mestilah sekurang-kurangnya {{min}} aksara',
  'user.error.tooManyRequests': 'Terlalu banyak percubaan. Sila tunggu dan cuba lagi.',
  'user.error.webhookUnauthorized': 'Pemberitahuan pembayaran tanpa kebenaran',
  'user.error.credentialsNested':
    'Titik akhir log masuk ini membaca kelayakan di peringkat atas, tetapi badan ini menyusunnya di bawah {{envelope}}. Tetapkan loginEndpoint kepada laluan yang membuka balutan sampul surat ini, atau gunakan createRequestHandler dengan mapRequest untuk membuka balutan req.body[ {{envelope}}] sebelum handlers.logIn.',
  'user.error.oauthStateMismatch': 'Ketidakpadanan keadaan OAuth — kemungkinan serangan CSRF',
  'user.error.avatarTooLarge': 'Avatar mestilah {{max}} aksara atau kurang.',
  'user.error.bioTooLong': 'Bio mestilah {{max}} aksara atau kurang.',
  'user.error.noUpdatableFields': 'Tiada medan yang boleh dikemas kini disediakan.',
  'user.error.oauthDataInvalid': 'oauthData mestilah objek.',
  'user.error.subscriptionActivationRequiresVerification':
    'Pengaktifan langganan mesti melalui pengesahan resit — gunakan POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Tiada akaun pengebilan {{provider}} ditemui untuk pengguna ini.',
  'user.payment.portalFailed': 'Tidak dapat membuka portal pengebilan {{provider}} .',
  'user.payment.portalNotSupported': '{{provider}} tidak menawarkan portal pengebilan.',
  'user.payment.subscriptionOwnershipMismatch': 'Langganan ini bukan milik akaun anda.',
  'user.payment.transactionAlreadyClaimed': 'Pembelian ini sudah dikaitkan dengan akaun lain.',
  'user.error.completeTargetMissing':
    'Tiada akaun wujud dengan id yang dibekalkan sebagai completeId.',
  'user.error.completeIdentityMismatch':
    'Nama pengguna atau e-mel yang diberikan tidak mengenal pasti akaun completeId.',
  'user.error.completeNotOwned':
    'Akaun completeId log masuk melalui OAuth; kelayakannya tidak diperuntukkan di sini.',
  'user.error.identityRequired':
    'Peruntukan memerlukan nama pengguna atau e-mel untuk mengenal pasti akaun tersebut.',
  'user.error.usernameEmailConflict':
    'Nama pengguna dan e-mel tersebut dimiliki oleh dua akaun sedia ada yang berbeza.',
  'user.error.oauthEmailCollision':
    'Akaun telah wujud untuk e-mel ini. Sila log masuk dengan kaedah asal anda, kemudian pautkan pembekal ini daripada tetapan akaun anda.',
  'user.error.passwordPolicy': 'Kata laluan tidak memenuhi keperluan keselamatan.',
  'user.error.tooManyAttempts': 'Terlalu banyak percubaan yang gagal. Cuba lagi nanti.',
}
