import type { UserTranslations } from './types.js'

/** User translations for Marathi. */
export const mr: UserTranslations = {
  'user.error.badRequest': 'चुकीची विनंती.',
  'user.error.notFound': 'सापडले नाही.',
  'user.error.failedToCreateSession': 'सत्र तयार करण्यात अयशस्वी.',
  'user.error.usernameRequired': 'वापरकर्तानाव आवश्यक आहे.',
  'user.error.passwordRequired': 'पासवर्ड आवश्यक आहे.',
  'user.error.emailInvalid': 'ईमेल अवैध आहे.',
  'user.error.usernameUnavailable': 'वापरकर्तानाव अनुपलब्ध आहे.',
  'user.error.emailAlreadyRegistered': 'ईमेल आधीपासून नोंदणीकृत आहे.',
  'user.error.failedToHashPassword': 'पासवर्ड हॅश करण्यात अयशस्वी.',
  'user.error.invalidCredentials': 'अवैध क्रेडेन्शियल्स.',
  'user.error.invalidTwoFactorToken': 'अवैध द्वि-घटक टोकन.',
  'user.error.twoFactorVerificationUnavailable': 'द्वि-घटक सत्यापन अनुपलब्ध.',
  'user.error.loginFailed': 'लॉगिन अयशस्वी.',
  'user.notification.newLogin': 'नवीन लॉगिन',
  'user.notification.newLoginBody': '{{deviceName}} वरून नवीन लॉगिन.',
  'user.error.usernameCannotBeEmpty': 'वापरकर्तानाव रिक्त असू शकत नाही.',
  'user.error.usernameInvalid':
    'वापरकर्तानावात फक्त अक्षरे, अंक, बिंदू, हायफन आणि अंडरस्कोर असू शकतात.',
  'user.error.bodyNestedUnderUser':
    'ही विनंती तिची फील्ड "user" खाली ठेवते; वापरकर्तानाव, ईमेल आणि पासवर्ड वरच्या स्तरावर पाठवा.',
  'user.error.failedToUpdateUser': 'वापरकर्ता अपडेट करण्यात अयशस्वी.',
  'user.error.failedToDeleteUser': 'वापरकर्ता हटवण्यात अयशस्वी.',
  'user.error.failedToReadUser': 'वापरकर्ता वाचण्यात अयशस्वी.',
  'user.error.emailRequired': 'ईमेल आवश्यक आहे.',
  'user.email.passwordResetSubject': '{{appName}} - पासवर्ड रीसेट',
  'user.email.passwordResetText': 'तुमचा पासवर्ड रीसेट टोकन: {{token}}',
  'user.email.passwordResetLink': 'येथे तुमचा पासवर्ड रीसेट करा: {{url}}',
  'user.email.passwordResetHtml': '<p>तुमचा पासवर्ड रीसेट टोकन: <strong>{{token}}</strong></p>',
  'user.email.passwordResetHtmlLink': '<p><a href="{{url}}">तुमचा पासवर्ड रीसेट करा</a></p>',
  'user.error.failedToProcessPasswordReset': 'पासवर्ड रीसेट प्रक्रिया करण्यात अयशस्वी.',
  'user.error.passwordResetUnavailable': 'पासवर्ड रीसेट उपलब्ध नाही.',
  'user.error.newPasswordRequired': 'नवीन पासवर्ड आवश्यक आहे.',
  'user.error.currentPasswordRequired': 'सध्याचा पासवर्ड आवश्यक आहे.',
  'user.error.currentPasswordIncorrect': 'सध्याचा पासवर्ड चुकीचा आहे.',
  'user.error.failedToUpdatePassword': 'पासवर्ड अपडेट करण्यात अयशस्वी.',
  'user.error.planKeyRequired': 'planKey आवश्यक आहे.',
  'user.error.invalidPlan': 'अवैध प्लॅन.',
  'user.error.failedToUpdateSubscription': 'सबस्क्रिप्शन अपडेट करण्यात अयशस्वी.',
  'user.error.failedToUpdatePlan': 'प्लॅन अपडेट करण्यात अयशस्वी.',
  'user.error.twoFactorNotAvailable': 'द्वि-घटक प्रमाणीकरण उपलब्ध नाही.',
  'user.error.twoFactorRequiresPassword':
    'या खात्यावर द्वि-घटक प्रमाणीकरण सक्षम आहे. सुरू ठेवण्यासाठी तुमच्या ईमेल आणि पासवर्डने साइन इन करा.',
  'user.error.tokenRequired': 'टोकन आवश्यक आहे.',
  'user.error.noPendingTwoFactorSetup':
    'प्रलंबित द्वि-घटक सेटअप नाही. प्रथम "setup" क्रियेसह कॉल करा.',
  'user.error.invalidToken': 'अवैध टोकन.',
  'user.error.twoFactorRequired': 'द्वि-घटक कोड आवश्यक आहे.',
  'user.error.twoFactorNotEnabled': 'द्वि-घटक सक्रिय नाही.',
  'user.error.invalidAction': 'अवैध क्रिया. "setup", "enable", किंवा "disable" वापरा.',
  'user.error.twoFactorOperationFailed': 'द्वि-घटक ऑपरेशन अयशस्वी.',
  'user.error.oauthServerNotConfigured': 'OAuth सर्व्हर "{{server}}" कॉन्फिगर केलेले नाही.',
  'user.error.oauthVerificationFailed': 'OAuth सत्यापन अयशस्वी.',
  'user.error.failedToCreateUser': 'वापरकर्ता तयार करण्यात अयशस्वी.',
  'user.error.oauthLoginFailed': 'OAuth लॉगिन अयशस्वी.',
  'user.error.unauthorized': 'अनधिकृत',
  'user.error.passwordTooLong': 'पासवर्ड जास्तीत जास्त {{max}} अक्षरांचा असावा.',
  'user.error.passwordTooShort': 'पासवर्ड किमान {{min}} अक्षरांचा असला पाहिजे.',
  'user.error.tooManyRequests': 'खूप प्रयत्न झाले आहेत. कृपया थांबा आणि पुन्हा प्रयत्न करा.',
  'user.error.webhookUnauthorized': 'अनधिकृत पेमेंटची सूचना',
  'user.error.credentialsNested':
    'हा लॉगिन एंडपॉइंट शीर्ष स्तरावर क्रेडेन्शियल्स वाचतो, परंतु ही बॉडी त्यांना {{envelope}} अंतर्गत नेस्ट करते. हा एनव्हलप अनरॅप करणाऱ्या रूटवर loginEndpoint सेट करा, किंवा handlers.logIn च्या आधी req.body[ {{envelope}}] अनरॅप करण्यासाठी mapRequest सह createRequestHandler वापरा.',
  'user.error.oauthStateMismatch': 'OAuth स्थितीतील विसंगती — संभाव्य CSRF हल्ला',
  'user.error.avatarTooLarge':
    'अवतार {{max}} अक्षरांचा किंवा त्यापेक्षा कमी अक्षरांचा असला पाहिजे.',
  'user.error.bioTooLong': 'बायो {{max}} अक्षरांचा किंवा त्यापेक्षा कमी असावा.',
  'user.error.noUpdatableFields': 'अद्ययावत करण्यायोग्य कोणतीही फील्ड प्रदान केली नव्हती.',
  'user.error.oauthDataInvalid': 'oauthData हा एक ऑब्जेक्ट असणे आवश्यक आहे.',
  'user.error.subscriptionActivationRequiresVerification':
    'सदस्यता सक्रियकरण पावती पडताळणीद्वारेच झाले पाहिजे — POST /users /:id/verify-payment/:provider वापरा.',
  'user.payment.noBillingAccount':
    'या वापरकर्त्यासाठी कोणतेही {{provider}} बिलिंग खाते आढळले नाही.',
  'user.payment.portalFailed': '{{provider}} बिलिंग पोर्टल उघडता आले नाही.',
  'user.payment.portalNotSupported': '{{provider}} बिलिंग पोर्टल देत नाही.',
  'user.payment.subscriptionOwnershipMismatch': 'ही सदस्यता तुमच्या खात्याशी संबंधित नाही.',
  'user.payment.transactionAlreadyClaimed': 'ही खरेदी आधीच दुसऱ्या खात्याशी जोडलेली आहे.',
  'user.error.completeTargetMissing':
    'completeId म्हणून दिलेल्या आयडीचे कोणतेही खाते अस्तित्वात नाही.',
  'user.error.completeIdentityMismatch':
    'दिलेले वापरकर्तानाव किंवा ईमेल हे completeId खात्याची ओळख पटवत नाही.',
  'user.error.completeNotOwned':
    'completeId खाते OAuth द्वारे साइन इन करते; त्याची क्रेडेन्शियल्स येथे प्रदान केली जात नाहीत.',
  'user.error.identityRequired':
    'खाते ओळखण्यासाठी प्रोव्हिजनिंगला वापरकर्तानाव किंवा ईमेलची आवश्यकता असते.',
  'user.error.usernameEmailConflict':
    'वापरकर्त्याचे नाव आणि ईमेल हे दोन वेगवेगळ्या, आधीपासून अस्तित्वात असलेल्या खात्यांचे आहेत.',
  'user.error.oauthEmailCollision':
    'या ईमेलसाठी आधीच एक खाते अस्तित्वात आहे. कृपया तुमच्या मूळ पद्धतीद्वारे साइन इन करा, त्यानंतर तुमच्या खाते सेटिंग्जमधून हा प्रदाता लिंक करा.',
  'user.error.passwordPolicy': 'पासवर्ड सुरक्षा निकष पूर्ण करत नाही.',
  'user.error.tooManyAttempts':
    'खूप जास्त प्रयत्न अयशस्वी झाले आहेत. कृपया नंतर पुन्हा प्रयत्न करा.',
}
