# @molecule/api-emails-ses

## 1.0.12

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.11

### Patch Changes

- Harden request parsing, credential validation, rate limiting, OAuth identity checks, and email delivery with sanitized failure telemetry.

## 1.0.10

### Patch Changes

- Updated dependencies
  - @molecule/api-analytics@1.1.2

## 1.0.9

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.7

### Patch Changes

- 9237172: api-analytics gains `trackBondFailure` — the standard bond failure telemetry (`bond.failure` events, best-effort and throttled) that makes every vendor-facing bond failure queryable. The email, S3 uploads and Stripe bonds emit it at their vendor failure boundaries, including swallowed ones like a webhook handler returning null.
- Updated dependencies [9237172]
  - @molecule/api-analytics@1.1.0

## 1.0.6

### Patch Changes

- Security dependency bumps for the audit gate: e2b 2.38.3 → 2.51.0, nodemailer 9.1.1 → 10.0.12 (a process-global DNS cache could reuse a TLS `servername` across transports), undici 7.29.0 → 7.30.0 (DoS via an unhandled WebSocket-permessage error). No API changes — the same `createTransport`/`sendMail` calls, the same webhook delivery and preview-fetch code, the same E2B `Sandbox` methods.

## 1.0.5

### Patch Changes

- 04d3f3b: Type-only: nodemailer types are imported as a namespace. No runtime change.

## 1.0.3

### Patch Changes

- e96fd5c: Pins nodemailer 9.1.1, fixing the four advisories against ≤9.1.0 (resolveContent bypass, IDN allow-list bypass, addressparser O(n²), RFC 5322 comment mis-parse).

## 1.0.2

### Patch Changes

- 8a62afc: Route SES calls through the outbound proxy when one is configured. The AWS SDK v3 builds its own agent and reads no proxy variable, so on a host whose only egress path is a proxy every send failed with a bare connection error; the client now receives a CONNECT-capable agent via its own `requestHandler` option, resolved against `AWS_SES_ENDPOINT` when set and the regional endpoint otherwise so `NO_PROXY` is honoured. Nothing is passed when no proxy is configured.
- Updated dependencies [8b35739]
  - @molecule/api-proxy-agent@1.1.0

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-emails@1.0.1
  - @molecule/api-secrets@1.0.1
