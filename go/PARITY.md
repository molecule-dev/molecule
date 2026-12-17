# Go API parity

Run `python3 go/scripts/parity.py` from the repository root to regenerate this scorecard and `go/parity.json`. CI runs the same command with `--check`.

Each inventory entry records a SHA-256 digest of the package's source files. Source changes appear in the inventory independently of the package version.

<!-- prettier-ignore -->
| API package group | Total | Verified | Partial | Unported |
| --- | ---: | ---: | ---: | ---: |
| ai | 7 | 6 | 1 | 0 |
| bonds | 395 | 273 | 9 | 113 |
| ci | 2 | 1 | 0 | 1 |
| core | 132 | 101 | 0 | 31 |
| infrastructure | 10 | 6 | 0 | 4 |
| locales | 37 | 37 | 0 | 0 |
| middleware | 7 | 7 | 0 | 0 |
| resources | 51 | 51 | 0 | 0 |
| staging | 1 | 1 | 0 | 0 |
| testing | 2 | 2 | 0 | 0 |
| utilities | 34 | 34 | 0 | 0 |
| **All packages** | 678 | 519 | 10 | 149 |

Evidence modes count packages and may overlap.

<!-- prettier-ignore -->
| Verification mode | Packages with evidence |
| --- | ---: |
| browser-e2e | 5 |
| client-e2e | 29 |
| contract | 488 |
| local-live | 230 |
| stub-server | 215 |
| vendor-live | 111 |

Every row in [the inventory](parity.json) comes from an API package in the root npm workspaces. Packages start as unported. Add implementation files, named test cases and verification modes to [the evidence file](parity-evidence.json) as contracts pass. Use partial for a subset of a public contract and verified for its complete contract.

## Open vendor checks

The listed requests reached their configured vendors and returned a refusal. The packages remain Partial.

<!-- prettier-ignore -->
| API package | Check | Vendor response | Receipt |
| --- | --- | --- | --- |
| `@molecule/api-ai-alibaba` | `TestAlibabaAndMiniMaxNativeToolResponsesLive/alibaba` | `HTTP 403` | [JSON](evidence/vendor-attempt-alibaba-responses-48d4bcd29a.json) |
| `@molecule/api-ai-translation-deepl` | `TestTranslationVendorsLive/deepl` | `HTTP 456` | [JSON](evidence/vendor-attempt-deepl-translate-4808fee985.json) |
| `@molecule/api-emails-inbound-ses` | `TestLiveSESReceiptRulesPermission` | `HTTP 403` | [JSON](evidence/vendor-attempt-ses-inbound-5a7eea510e.json) |
| `@molecule/api-emails-mailgun` | `TestMailgunSandboxLive` | `HTTP 403` | [JSON](evidence/vendor-attempt-mailgun-sendgrid-sandbox-55e62874d1.json) |
| `@molecule/api-emails-sendgrid` | `TestSendGridSandboxLive` | `HTTP 401` | [JSON](evidence/vendor-attempt-mailgun-sendgrid-sandbox-55e62874d1.json) |
| `@molecule/api-emails-ses` | `TestSESCredentialLive` | `HTTP 403` | [JSON](evidence/vendor-attempt-ses-outbound-d678e5bd7d.json) |
| `@molecule/api-emails-ses` | `TestSESMailboxSimulatorLive` | `HTTP 403` | [JSON](evidence/vendor-attempt-ses-outbound-d678e5bd7d.json) |
| `@molecule/api-geolocation-google` | `TestGoogleMapsLive/geocode` | `REQUEST_DENIED` | [JSON](evidence/vendor-live-google-maps-denial-7b5cd32d4d.json) |
| `@molecule/api-geolocation-google` | `TestGoogleMapsLive/places` | `REQUEST_DENIED` | [JSON](evidence/vendor-live-google-maps-denial-7b5cd32d4d.json) |
| `@molecule/api-geolocation-google` | `TestGoogleMapsLive/timezone` | `REQUEST_DENIED` | [JSON](evidence/vendor-live-google-maps-denial-7b5cd32d4d.json) |
| `@molecule/api-oauth-gitlab` | `TestGitLabOAuthApplicationLive/unissued_grant` | `HTTP 401` | [JSON](evidence/vendor-live-gitlab-application-9ca1e6a7c2.json) |
| `@molecule/api-weather-openweather` | `TestOpenWeatherLive` | `HTTP 401` | [JSON](evidence/vendor-attempt-openweather-one-call-8c513d5147.json) |
