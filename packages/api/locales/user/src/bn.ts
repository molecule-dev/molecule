import type { UserTranslations } from './types.js'

/** User translations for Bengali. */
export const bn: UserTranslations = {
  'user.error.badRequest': 'অবৈধ অনুরোধ।',
  'user.error.notFound': 'পাওয়া যায়নি।',
  'user.error.failedToCreateSession': 'সেশন তৈরি করতে ব্যর্থ।',
  'user.error.usernameRequired': 'ব্যবহারকারীর নাম প্রয়োজন।',
  'user.error.passwordRequired': 'পাসওয়ার্ড প্রয়োজন।',
  'user.error.emailInvalid': 'ইমেইল অবৈধ।',
  'user.error.usernameUnavailable': 'ব্যবহারকারীর নাম অনুপলব্ধ।',
  'user.error.emailAlreadyRegistered': 'ইমেইল ইতিমধ্যে নিবন্ধিত।',
  'user.error.failedToHashPassword': 'পাসওয়ার্ড হ্যাশ করতে ব্যর্থ।',
  'user.error.invalidCredentials': 'অবৈধ শংসাপত্র।',
  'user.error.invalidTwoFactorToken': 'অবৈধ দ্বি-ফ্যাক্টর টোকেন।',
  'user.error.twoFactorVerificationUnavailable': 'দ্বি-ফ্যাক্টর যাচাইকরণ অনুপলব্ধ।',
  'user.error.loginFailed': 'লগইন ব্যর্থ।',
  'user.notification.newLogin': 'নতুন লগইন',
  'user.notification.newLoginBody': '{{deviceName}} থেকে নতুন লগইন।',
  'user.error.usernameCannotBeEmpty': 'ব্যবহারকারীর নাম খালি রাখা যাবে না।',
  'user.error.usernameInvalid':
    'ব্যবহারকারীর নামে শুধু অক্ষর, সংখ্যা, বিন্দু, হাইফেন এবং আন্ডারস্কোর থাকতে পারে।',
  'user.error.bodyNestedUnderUser':
    'এই অনুরোধ তার ক্ষেত্রগুলি "user"-এর ভিতরে রাখে; ব্যবহারকারীর নাম, ইমেল এবং পাসওয়ার্ড শীর্ষ স্তরে পাঠান।',
  'user.error.failedToUpdateUser': 'ব্যবহারকারী আপডেট করতে ব্যর্থ।',
  'user.error.failedToDeleteUser': 'ব্যবহারকারী মুছতে ব্যর্থ।',
  'user.error.failedToReadUser': 'ব্যবহারকারী পড়তে ব্যর্থ।',
  'user.error.emailRequired': 'ইমেইল প্রয়োজন।',
  'user.email.passwordResetSubject': '{{appName}} - পাসওয়ার্ড রিসেট',
  'user.email.passwordResetText': 'আপনার পাসওয়ার্ড রিসেট টোকেন: {{token}}',
  'user.email.passwordResetLink': 'এখানে আপনার পাসওয়ার্ড রিসেট করুন: {{url}}',
  'user.email.passwordResetHtml': '<p>আপনার পাসওয়ার্ড রিসেট টোকেন: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">আপনার পাসওয়ার্ড রিসেট করুন</a></p>',
  'user.error.failedToProcessPasswordReset': 'পাসওয়ার্ড রিসেট প্রক্রিয়া করতে ব্যর্থ।',
  'user.error.passwordResetUnavailable': 'পাসওয়ার্ড রিসেট উপলব্ধ নয়।',
  'user.error.newPasswordRequired': 'নতুন পাসওয়ার্ড প্রয়োজন।',
  'user.error.currentPasswordRequired': 'বর্তমান পাসওয়ার্ড প্রয়োজন।',
  'user.error.currentPasswordIncorrect': 'বর্তমান পাসওয়ার্ড ভুল।',
  'user.error.failedToUpdatePassword': 'পাসওয়ার্ড আপডেট করতে ব্যর্থ।',
  'user.error.planKeyRequired': 'planKey প্রয়োজন।',
  'user.error.invalidPlan': 'অবৈধ প্ল্যান।',
  'user.error.failedToUpdateSubscription': 'সাবস্ক্রিপশন আপডেট করতে ব্যর্থ।',
  'user.error.failedToUpdatePlan': 'প্ল্যান আপডেট করতে ব্যর্থ।',
  'user.error.twoFactorNotAvailable': 'দ্বি-ফ্যাক্টর প্রমাণীকরণ উপলব্ধ নয়।',
  'user.error.twoFactorRequiresPassword':
    'এই অ্যাকাউন্টে দ্বি-ফ্যাক্টর প্রমাণীকরণ সক্রিয় রয়েছে। চালিয়ে যেতে আপনার ইমেইল ও পাসওয়ার্ড দিয়ে সাইন ইন করুন।',
  'user.error.tokenRequired': 'টোকেন প্রয়োজন।',
  'user.error.noPendingTwoFactorSetup':
    'কোনো মুলতুবি দ্বি-ফ্যাক্টর সেটআপ নেই। প্রথমে "setup" অ্যাকশন দিয়ে কল করুন।',
  'user.error.invalidToken': 'অবৈধ টোকেন।',
  'user.error.twoFactorRequired': 'একটি দ্বি-ফ্যাক্টর কোড প্রয়োজন।',
  'user.error.twoFactorNotEnabled': 'দ্বি-ফ্যাক্টর সক্রিয় নয়।',
  'user.error.invalidAction': 'অবৈধ অ্যাকশন। "setup", "enable", বা "disable" ব্যবহার করুন।',
  'user.error.twoFactorOperationFailed': 'দ্বি-ফ্যাক্টর অপারেশন ব্যর্থ।',
  'user.error.oauthServerNotConfigured': 'OAuth সার্ভার "{{server}}" কনফিগার করা হয়নি।',
  'user.error.oauthVerificationFailed': 'OAuth যাচাইকরণ ব্যর্থ।',
  'user.error.failedToCreateUser': 'ব্যবহারকারী তৈরি করতে ব্যর্থ।',
  'user.error.oauthLoginFailed': 'OAuth লগইন ব্যর্থ।',
  'user.error.unauthorized': 'অননুমোদিত',
  'user.error.passwordTooLong': 'পাসওয়ার্ডে সর্বাধিক {{max}} টি অক্ষর থাকতে হবে।',
  'user.error.passwordTooShort': 'পাসওয়ার্ড অবশ্যই কমপক্ষে {{min}} অক্ষরের হতে হবে।',
  'user.error.tooManyRequests':
    'অনেকবার চেষ্টা করা হয়েছে। অনুগ্রহ করে অপেক্ষা করুন এবং আবার চেষ্টা করুন।',
  'user.error.webhookUnauthorized': 'অননুমোদিত অর্থপ্রদানের বিজ্ঞপ্তি',
  'user.error.credentialsNested':
    'এই লগইন এন্ডপয়েন্টটি টপ লেভেল থেকে ক্রেডেনশিয়াল পড়ে, কিন্তু এর বডি সেগুলোকে {{envelope}} নিচে রাখে। loginEndpoint-কে সেই রাউটে সেট করুন যা এই এনভেলপটিকে আনর‍্যাপ করে, অথবা handlers.logIn-এর আগে req.body[ {{envelope}}] আনর‍্যাপ করতে mapRequest-এর সাথে createRequestHandler ব্যবহার করুন।',
  'user.error.oauthStateMismatch': 'OAuth অবস্থার অমিল — সম্ভাব্য CSRF আক্রমণ',
  'user.error.avatarTooLarge': 'অবতারটি অবশ্যই {{max}} অক্ষর বা তার কম হতে হবে।',
  'user.error.bioTooLong': 'জীবনবৃত্তান্ত অবশ্যই {{max}} অক্ষর বা তার কম হতে হবে।',
  'user.error.noUpdatableFields': 'আপডেটযোগ্য কোনো ফিল্ড প্রদান করা হয়নি।',
  'user.error.oauthDataInvalid': 'oauthData অবশ্যই একটি অবজেক্ট হতে হবে।',
  'user.error.subscriptionActivationRequiresVerification':
    'সাবস্ক্রিপশন সক্রিয় করার জন্য রসিদ যাচাইকরণ আবশ্যক — এর জন্য POST /users /:id/verify-payment/:provider ব্যবহার করুন।',
  'user.payment.noBillingAccount':
    'এই ব্যবহারকারীর জন্য কোনো {{provider}} বিলিং অ্যাকাউন্ট খুঁজে পাওয়া যায়নি।',
  'user.payment.portalFailed': '{{provider}} বিলিং পোর্টালটি খোলা যায়নি।',
  'user.payment.portalNotSupported': '{{provider}} কোনো বিলিং পোর্টাল প্রদান করে না।',
  'user.payment.subscriptionOwnershipMismatch':
    'এই সাবস্ক্রিপশনটি আপনার অ্যাকাউন্টের অন্তর্ভুক্ত নয়।',
  'user.payment.transactionAlreadyClaimed':
    'এই কেনাকাটাটি ইতিমধ্যেই অন্য একটি অ্যাকাউন্টের সাথে যুক্ত আছে।',
  'user.error.completeTargetMissing': 'completeId হিসেবে প্রদত্ত আইডি দিয়ে কোনো অ্যাকাউন্ট নেই।',
  'user.error.completeIdentityMismatch':
    'প্রদত্ত ইউজারনেম বা ইমেল completeId অ্যাকাউন্টটিকে শনাক্ত করে না।',
  'user.error.completeNotOwned':
    'completeId অ্যাকাউন্টটি OAuth-এর মাধ্যমে সাইন ইন করে; এর ক্রেডেনশিয়াল এখানে সরবরাহ করা হয় না।',
  'user.error.identityRequired':
    'অ্যাকাউন্ট শনাক্ত করার জন্য প্রোভিশনিং-এর ক্ষেত্রে একটি ইউজারনেম বা ইমেইল প্রয়োজন হয়।',
  'user.error.usernameEmailConflict': 'ইউজারনেম এবং ইমেইলটি দুটি ভিন্ন বিদ্যমান অ্যাকাউন্টের।',
  'user.error.oauthEmailCollision':
    'এই ইমেইলের জন্য ইতিমধ্যেই একটি অ্যাকাউন্ট রয়েছে। অনুগ্রহ করে আপনার আগের পদ্ধতিতে সাইন ইন করুন, তারপর আপনার অ্যাকাউন্ট সেটিংস থেকে এই প্রোভাইডারটিকে লিঙ্ক করুন।',
  'user.error.passwordPolicy': 'পাসওয়ার্ডটি নিরাপত্তা মানদণ্ড পূরণ করে না।',
  'user.error.tooManyAttempts': 'অনেকবার ব্যর্থ চেষ্টা। পরে আবার চেষ্টা করুন।',
}
