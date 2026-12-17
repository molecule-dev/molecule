import type { UserTranslations } from './types.js'

/** User translations for Indonesian. */
export const id: UserTranslations = {
  'user.error.badRequest': 'Permintaan tidak valid.',
  'user.error.notFound': 'Tidak ditemukan.',
  'user.error.failedToCreateSession': 'Gagal membuat sesi.',
  'user.error.usernameRequired': 'Username diperlukan.',
  'user.error.passwordRequired': 'Password diperlukan.',
  'user.error.emailInvalid': 'Email tidak valid.',
  'user.error.usernameUnavailable': 'Username tidak tersedia.',
  'user.error.emailAlreadyRegistered': 'Email sudah terdaftar.',
  'user.error.failedToHashPassword': 'Gagal meng-hash password.',
  'user.error.invalidCredentials': 'Kredensial tidak valid.',
  'user.error.invalidTwoFactorToken': 'Token two-factor tidak valid.',
  'user.error.twoFactorVerificationUnavailable': 'Verifikasi two-factor tidak tersedia.',
  'user.error.loginFailed': 'Login gagal.',
  'user.notification.newLogin': 'Login Baru',
  'user.notification.newLoginBody': 'Login baru dari {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Username tidak boleh kosong.',
  'user.error.usernameInvalid':
    'Nama pengguna hanya boleh berisi huruf, angka, titik, tanda hubung, dan garis bawah.',
  'user.error.bodyNestedUnderUser':
    'Body ini menaruh kolomnya di bawah "user"; kirim nama pengguna, email, dan kata sandi di tingkat teratas.',
  'user.error.failedToUpdateUser': 'Gagal memperbarui pengguna.',
  'user.error.failedToDeleteUser': 'Gagal menghapus pengguna.',
  'user.error.failedToReadUser': 'Gagal membaca pengguna.',
  'user.error.emailRequired': 'Email diperlukan.',
  'user.email.passwordResetSubject': '{{appName}} - Reset Password',
  'user.email.passwordResetText': 'Token reset password Anda adalah: {{token}}',
  'user.email.passwordResetLink': 'Reset password Anda di: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Token reset password Anda adalah: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Reset password Anda</a></p>',
  'user.error.failedToProcessPasswordReset': 'Gagal memproses reset password.',
  'user.error.passwordResetUnavailable': 'Pengaturan ulang kata sandi tidak tersedia.',
  'user.error.newPasswordRequired': 'Password baru diperlukan.',
  'user.error.currentPasswordRequired': 'Password saat ini diperlukan.',
  'user.error.currentPasswordIncorrect': 'Password saat ini salah.',
  'user.error.failedToUpdatePassword': 'Gagal memperbarui password.',
  'user.error.planKeyRequired': 'planKey diperlukan.',
  'user.error.invalidPlan': 'Paket tidak valid.',
  'user.error.failedToUpdateSubscription': 'Gagal memperbarui langganan.',
  'user.error.failedToUpdatePlan': 'Gagal memperbarui paket.',
  'user.error.twoFactorNotAvailable': 'Autentikasi two-factor tidak tersedia.',
  'user.error.twoFactorRequiresPassword':
    'Autentikasi two-factor diaktifkan pada akun ini. Masuk dengan email dan kata sandi Anda untuk melanjutkan.',
  'user.error.tokenRequired': 'Token diperlukan.',
  'user.error.noPendingTwoFactorSetup':
    'Tidak ada pengaturan two-factor yang tertunda. Panggil dengan action "setup" terlebih dahulu.',
  'user.error.invalidToken': 'Token tidak valid.',
  'user.error.twoFactorRequired': 'Kode two-factor diperlukan.',
  'user.error.twoFactorNotEnabled': 'Two-factor tidak diaktifkan.',
  'user.error.invalidAction': 'Action tidak valid. Gunakan "setup", "enable", atau "disable".',
  'user.error.twoFactorOperationFailed': 'Operasi two-factor gagal.',
  'user.error.oauthServerNotConfigured': 'OAuth server "{{server}}" belum dikonfigurasi.',
  'user.error.oauthVerificationFailed': 'Verifikasi OAuth gagal.',
  'user.error.failedToCreateUser': 'Gagal membuat pengguna.',
  'user.error.oauthLoginFailed': 'Login OAuth gagal.',
  'user.error.unauthorized': 'Tidak sah',
  'user.error.passwordTooLong': 'Kata sandi harus paling banyak terdiri dari {{max}} karakter.',
  'user.error.passwordTooShort': 'Kata sandi harus minimal {{min}} karakter.',
  'user.error.tooManyRequests': 'Terlalu banyak percobaan. Mohon tunggu dan coba lagi.',
  'user.error.webhookUnauthorized': 'Pemberitahuan pembayaran tidak sah',
  'user.error.credentialsNested':
    'Endpoint login ini membaca kredensial di tingkat atas, tetapi body ini membungkusnya di bawah {{envelope}}. Atur loginEndpoint ke rute yang membuka bungkus envelope ini, atau gunakan createRequestHandler dengan mapRequest untuk membuka bungkus req.body[ {{envelope}}] sebelum handlers.logIn.',
  'user.error.oauthStateMismatch': 'Ketidaksesuaian status OAuth — kemungkinan serangan CSRF',
  'user.error.avatarTooLarge': 'Avatar harus memiliki {{max}} karakter atau kurang.',
  'user.error.bioTooLong': 'Bio harus berisi {{max}} karakter atau kurang.',
  'user.error.noUpdatableFields': 'Tidak ada kolom yang dapat diperbarui yang disediakan.',
  'user.error.oauthDataInvalid': 'oauthData harus berupa objek.',
  'user.error.subscriptionActivationRequiresVerification':
    'Aktivasi langganan harus melalui verifikasi tanda terima — gunakan POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Tidak ditemukan akun penagihan {{provider}} untuk pengguna ini.',
  'user.payment.portalFailed': 'Tidak dapat membuka portal penagihan {{provider}} .',
  'user.payment.portalNotSupported': '{{provider}} tidak menawarkan portal penagihan.',
  'user.payment.subscriptionOwnershipMismatch': 'Langganan ini bukan milik akun Anda.',
  'user.payment.transactionAlreadyClaimed': 'Pembelian ini sudah terkait dengan akun lain.',
  'user.error.completeTargetMissing':
    'Tidak ada akun yang terdaftar dengan ID yang diberikan sebagai completeId.',
  'user.error.completeIdentityMismatch':
    'Nama pengguna atau email yang diberikan tidak mengidentifikasi akun completeId.',
  'user.error.completeNotOwned':
    'Akun completeId masuk melalui OAuth; kredensialnya tidak disediakan di sini.',
  'user.error.identityRequired':
    'Proses penyediaan akun memerlukan nama pengguna atau alamat email untuk mengidentifikasi akun tersebut.',
  'user.error.usernameEmailConflict':
    'Nama pengguna dan email tersebut milik dua akun yang berbeda dan sudah ada.',
  'user.error.oauthEmailCollision':
    'Akun untuk email ini sudah ada. Silakan masuk menggunakan metode pembayaran awal Anda, lalu tautkan penyedia ini dari pengaturan akun Anda.',
  'user.error.passwordPolicy': 'Kata sandi tidak memenuhi persyaratan keamanan.',
  'user.error.tooManyAttempts': 'Terlalu banyak percobaan gagal. Coba lagi nanti.',
}
