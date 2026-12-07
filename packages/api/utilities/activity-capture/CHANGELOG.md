# @molecule/api-activity-capture

## 1.1.2

### Patch Changes

- The README's setup example awaits every setup call, because a setup that loads its provider lazily bonds it only after its own `await`.

## 1.1.1

### Patch Changes

- Updated dependencies
  - @molecule/api-emails-capture@1.0.5

## 1.1.0

### Minor Changes

- Add `setupActivityCapture()`, which records the email, SMS, push, webhook and channel messages an API sends in the molecule.dev Activity panel.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @molecule/api-channel-capture@1.0.4
  - @molecule/api-emails-capture@1.0.4
  - @molecule/api-push-capture@1.2.1
  - @molecule/api-sms-capture@1.0.4
  - @molecule/api-webhook-capture@1.0.4
