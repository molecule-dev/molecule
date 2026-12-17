import type { UserTranslations } from './types.js'

/** User translations for Vietnamese. */
export const vi: UserTranslations = {
  'user.error.badRequest': 'Yêu cầu không hợp lệ.',
  'user.error.notFound': 'Không tìm thấy.',
  'user.error.failedToCreateSession': 'Tạo phiên thất bại.',
  'user.error.usernameRequired': 'Yêu cầu tên người dùng.',
  'user.error.passwordRequired': 'Yêu cầu mật khẩu.',
  'user.error.emailInvalid': 'Email không hợp lệ.',
  'user.error.usernameUnavailable': 'Tên người dùng không khả dụng.',
  'user.error.emailAlreadyRegistered': 'Email đã được đăng ký.',
  'user.error.failedToHashPassword': 'Hash mật khẩu thất bại.',
  'user.error.invalidCredentials': 'Thông tin đăng nhập không hợp lệ.',
  'user.error.invalidTwoFactorToken': 'Token two-factor không hợp lệ.',
  'user.error.twoFactorVerificationUnavailable': 'Xác minh two-factor không khả dụng.',
  'user.error.loginFailed': 'Đăng nhập thất bại.',
  'user.notification.newLogin': 'Đăng nhập mới',
  'user.notification.newLoginBody': 'Đăng nhập mới từ {{deviceName}}.',
  'user.error.usernameCannotBeEmpty': 'Tên người dùng không được để trống.',
  'user.error.usernameInvalid':
    'Tên người dùng chỉ được chứa chữ cái, chữ số, dấu chấm, dấu gạch ngang và dấu gạch dưới.',
  'user.error.bodyNestedUnderUser':
    'Phần thân này lồng các trường của nó dưới "user"; hãy gửi tên người dùng, email và mật khẩu ở cấp cao nhất.',
  'user.error.failedToUpdateUser': 'Cập nhật người dùng thất bại.',
  'user.error.failedToDeleteUser': 'Xóa người dùng thất bại.',
  'user.error.failedToReadUser': 'Đọc người dùng thất bại.',
  'user.error.emailRequired': 'Yêu cầu email.',
  'user.email.passwordResetSubject': '{{appName}} - Đặt lại mật khẩu',
  'user.email.passwordResetText': 'Token đặt lại mật khẩu của bạn là: {{token}}',
  'user.email.passwordResetLink': 'Đặt lại mật khẩu của bạn tại: {{url}}',
  'user.email.passwordResetHtml':
    '<p>Token đặt lại mật khẩu của bạn là: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">Đặt lại mật khẩu của bạn</a></p>',
  'user.error.failedToProcessPasswordReset': 'Xử lý đặt lại mật khẩu thất bại.',
  'user.error.passwordResetUnavailable': 'Đặt lại mật khẩu không khả dụng.',
  'user.error.newPasswordRequired': 'Yêu cầu mật khẩu mới.',
  'user.error.currentPasswordRequired': 'Yêu cầu mật khẩu hiện tại.',
  'user.error.currentPasswordIncorrect': 'Mật khẩu hiện tại không đúng.',
  'user.error.failedToUpdatePassword': 'Cập nhật mật khẩu thất bại.',
  'user.error.planKeyRequired': 'Yêu cầu planKey.',
  'user.error.invalidPlan': 'Gói không hợp lệ.',
  'user.error.failedToUpdateSubscription': 'Cập nhật đăng ký thất bại.',
  'user.error.failedToUpdatePlan': 'Cập nhật gói thất bại.',
  'user.error.twoFactorNotAvailable': 'Xác thực two-factor không khả dụng.',
  'user.error.twoFactorRequiresPassword':
    'Xác thực two-factor đã được bật trên tài khoản này. Đăng nhập bằng email và mật khẩu của bạn để tiếp tục.',
  'user.error.tokenRequired': 'Yêu cầu token.',
  'user.error.noPendingTwoFactorSetup':
    'Không có thiết lập two-factor đang chờ. Gọi với action "setup" trước.',
  'user.error.invalidToken': 'Token không hợp lệ.',
  'user.error.twoFactorRequired': 'Yêu cầu mã two-factor.',
  'user.error.twoFactorNotEnabled': 'Two-factor chưa được bật.',
  'user.error.invalidAction': 'Action không hợp lệ. Sử dụng "setup", "enable" hoặc "disable".',
  'user.error.twoFactorOperationFailed': 'Thao tác two-factor thất bại.',
  'user.error.oauthServerNotConfigured': 'OAuth server "{{server}}" chưa được cấu hình.',
  'user.error.oauthVerificationFailed': 'Xác minh OAuth thất bại.',
  'user.error.failedToCreateUser': 'Tạo người dùng thất bại.',
  'user.error.oauthLoginFailed': 'Đăng nhập OAuth thất bại.',
  'user.error.unauthorized': 'Không được phép',
  'user.error.passwordTooLong': 'Mật khẩu phải có tối đa {{max}} ký tự.',
  'user.error.passwordTooShort': 'Mật khẩu phải có ít nhất {{min}} ký tự.',
  'user.error.tooManyRequests': 'Đã thử quá nhiều lần. Vui lòng chờ và thử lại.',
  'user.error.webhookUnauthorized': 'Thông báo thanh toán trái phép',
  'user.error.credentialsNested':
    'Điểm cuối đăng nhập này đọc thông tin đăng nhập ở cấp cao nhất, nhưng phần thân này lại lồng chúng vào bên trong {{envelope}}. Hãy đặt loginEndpoint thành tuyến đường giải nén envelope này, hoặc sử dụng createRequestHandler với mapRequest để giải nén req.body[ {{envelope}}] trước khi handlers.logIn.',
  'user.error.oauthStateMismatch': 'Lỗi không khớp trạng thái OAuth — khả năng tấn công CSRF',
  'user.error.avatarTooLarge': 'Ảnh đại diện phải có tối đa {{max}} ký tự.',
  'user.error.bioTooLong': 'Tiểu sử phải có tối đa {{max}} ký tự.',
  'user.error.noUpdatableFields': 'Không có trường nào có thể cập nhật được.',
  'user.error.oauthDataInvalid': 'oauthData phải là một đối tượng.',
  'user.error.subscriptionActivationRequiresVerification':
    'Việc kích hoạt đăng ký phải trải qua quá trình xác minh biên nhận — sử dụng POST /users /:id/verify-payment/:provider.',
  'user.payment.noBillingAccount':
    'Không tìm thấy tài khoản thanh toán {{provider}} nào cho người dùng này.',
  'user.payment.portalFailed': 'Không thể mở cổng thanh toán {{provider}} .',
  'user.payment.portalNotSupported': '{{provider}} không cung cấp cổng thanh toán.',
  'user.payment.subscriptionOwnershipMismatch': 'Gói đăng ký này không thuộc về tài khoản của bạn.',
  'user.payment.transactionAlreadyClaimed':
    'Giao dịch mua này đã được liên kết với một tài khoản khác.',
  'user.error.completeTargetMissing':
    'Hiện không có tài khoản nào có ID được cung cấp trong completeId.',
  'user.error.completeIdentityMismatch':
    'Tên người dùng hoặc email được cung cấp không xác định được tài khoản completeId.',
  'user.error.completeNotOwned':
    'Tài khoản completeId đăng nhập thông qua OAuth; thông tin đăng nhập của tài khoản này không được cung cấp ở đây.',
  'user.error.identityRequired':
    'Quá trình cấp phép yêu cầu tên người dùng hoặc email để xác định tài khoản.',
  'user.error.usernameEmailConflict':
    'Tên người dùng và địa chỉ email thuộc về hai tài khoản khác nhau hiện có.',
  'user.error.oauthEmailCollision':
    'Tài khoản cho địa chỉ email này đã tồn tại. Vui lòng đăng nhập bằng phương thức đăng nhập ban đầu của bạn, sau đó liên kết nhà cung cấp này từ cài đặt tài khoản.',
  'user.error.passwordPolicy': 'Mật khẩu không đáp ứng các yêu cầu bảo mật.',
  'user.error.tooManyAttempts': 'Đã có quá nhiều lần thử không thành công. Hãy thử lại sau.',
}
