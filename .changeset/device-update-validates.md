---
'@molecule/api-resource-device': patch
---

`PATCH /devices/:id` stores only the fields a client may change, each as its schema defines it, and answers 400 for a value of another type instead of storing it. An FCM or an APN push subscription is read as itself; it used to be read as an empty object.
