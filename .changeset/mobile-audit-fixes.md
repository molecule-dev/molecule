---
'@molecule/app-iap-revenuecat': patch
'@molecule/api-push-notifications-fcm': patch
'@molecule/api-ci-github-actions': patch
---

Fix expired subscription ownership checks in RevenueCat IAP, add APNs background headers and 401 token refresh in FCM push, and pass Android Gradle signing properties and Play service-account paths in mobile CI workflows.
