# Molecule for Java

This Java 21 Maven project is under development. The [scorecard](PARITY.md) distinguishes verified packages, partial implementations and outstanding ports. The default session provider signs RS256 JWTs and checks a digest of the signed session, user and device identifiers against the application session store. Production requires matching PKCS#8 and SPKI PEM keys in `JWT_PRIVATE_KEY` and `JWT_PUBLIC_KEY` or files under `JWT_KEYS_DIR`. Development uses a temporary key pair when no keys are configured, so restarting invalidates those sessions. Existing TypeScript device tables are not imported. Use isolated development databases for the contract tests.

## Build and test

From the repository root, install the repository's formatting dependencies and use Node 24, Python 3 and JDK 21. Install the pinned npm references separately so tests resolve published packages.

```sh
npm ci --prefix java/reference --ignore-scripts --no-audit --no-fund
for script in java/scripts/*.mjs; do node "$script" --check || exit 1; done
(cd java && ./mvnw -B clean verify)
python3 java/scripts/parity.py --check --reports
```

The wrapper checks the Maven archive's SHA-256. Maven runs Spotless, treats compiler warnings as errors and runs JUnit. The final command checks the inventory and looks up each verified contract in the Surefire reports. After changing upstream packages, run the affected sync scripts without `--check`, update `parity-evidence.json` and regenerate the inventory with `python3 java/scripts/parity.py`.

The [Java CI job](../.github/workflows/ci.yml) lists the service images and environment variables for live integration tests. Enable `MOLECULE_JAVA_POSTGRES=true` for PostgreSQL and pgvector and `MOLECULE_JAVA_SERVICES=true` for the other Docker services. Use Mailpit for the SMTP tests.

For the optional authenticated vendor suite, supply `OPENAI_API_KEY`, `DEEPSEEK_API_KEY` and `SENDGRID_API_KEY` through the environment and set `MOLECULE_JAVA_VENDOR_LIVE=true`. Also supply `MOONSHOT_API_KEY`, `XAI_API_KEY`, `DASHSCOPE_API_KEY`, `MINIMAX_API_KEY` and `ZHIPU_API_KEY` for the corresponding model catalogs. It reads model identifiers and account scopes. It sends no messages or inference requests. Keep raw Surefire reports private.

## Spring Boot integration

The `core` module provides application-scoped contracts and utilities. The `spring-boot` module contains adapters and HTTP routes. Import `dev.molecule.ResourceConfiguration` into the application configuration. To supply a custom service, expose a bean implementing the corresponding interface or provide a `BondConfiguration.Registration` bean.

```java
@Bean
BondConfiguration.Registration clockRegistration(Clock clock) {
  return registry -> registry.bond("clock", clock);
}
```

Inject `BondRegistry` and call `registry.require("clock", Clock.class)` from Java or `registry.require("clock", Clock::class.java)` from Kotlin. Each Spring application owns its registry. For named AI providers, resolve a specific name when multiple providers are installed.

| Spring property                          | Supported values                                                                        |
| ---------------------------------------- | --------------------------------------------------------------------------------------- |
| `molecule.database`                      | `sqlite` (default, `SQLITE_PATH`), `postgresql` (`DATABASE_URL`), `mysql` (`MYSQL_URL`) |
| `molecule.password`                      | `bcrypt` (default, `SALT_ROUNDS`) or `scrypt` with bcrypt verification                  |
| `molecule.jwt`                           | `jsonwebtoken` (default RS256) or `webcrypto` (HS256 with `JWT_SECRET`)                 |
| `molecule.ai-vector-store`               | `memory`, `chroma` or `pgvector` (PostgreSQL)                                           |
| `molecule.ai-embeddings`                 | `openai`                                                                                |
| `molecule.encryption`                    | `webcrypto` or `aes`                                                                    |
| `molecule.audit`                         | `file`                                                                                  |
| `molecule.permissions`                   | `custom`                                                                                |
| `molecule.error-tracking`                | `console`                                                                               |
| `molecule.sitemap`                       | `xml`                                                                                   |
| `molecule.rate-limit`                    | `memory` (default) or `redis` (`REDIS_URL`)                                             |
| `molecule.leadership`                    | `postgresql` (`DATABASE_URL`)                                                           |
| `molecule.logger`                        | `console` or `loglevel`                                                                 |
| `molecule.cache`                         | `memory`, `memcached` or `redis`                                                        |
| `molecule.queue`                         | `memory` or `rabbitmq`                                                                  |
| `molecule.secrets`                       | `env` or `doppler`                                                                      |
| `molecule.sms`                           | `capture`, `twilio` or `vonage`                                                         |
| `molecule.feature-flags`                 | `database`                                                                              |
| `molecule.emails`                        | `capture`, `sendgrid`, `resend`, `mailgun`, `sendmail` or `ses`                         |
| `molecule.analytics`                     | `mixpanel` or `posthog`                                                                 |
| `molecule.search`                        | `meilisearch` or `typesense`                                                            |
| `molecule.ai`                            | `alibaba`, `anthropic`, `deepseek`, `minimax`, `moonshot`, `openai`, `xai` or `zhipu`   |
| `molecule.comments`, `molecule.realtime` | `true` to enable                                                                        |

AI adapters currently support non-streaming chat with text and provider-specific image inputs. The wire tests intercept the published clients' requests and compare URLs, authentication headers, JSON bodies, text events and token usage with the JVM adapters. No language model grades the responses.

## Injecting API modules

The generated `spring-boot/src/main/resources/dev/molecule/modules.json` catalog lists verified core, AI, middleware, utility and locale packages in this revision. Set `molecule.modules` to a comma-separated list of those package names. Each entry registers a Spring bean under its full npm name. For example, with `molecule.modules=@molecule/api-cache,@molecule/api-locales-cache` and `molecule.cache=memory`, inject `CacheService` and use `@Qualifier("@molecule/api-locales-cache")` to select its `LocaleCatalog`. Provider categories still require a configured bond to perform operations. Utility classes keep their static APIs and expose a primary operation as a functional interface in `ModuleRegistrar`.

The PostgreSQL leadership bond holds a dedicated database session. Call `acquireLeadership` to start contending and `releaseLeadership` to stop. The feature flag provider creates the `feature_flags` table if absent. Email and SMS capture providers record activity locally unless a delivery provider is supplied to `Capture`. Use a test activity sink to inspect captured messages.

## Encryption

Choose `molecule.encryption=webcrypto` for the Web Crypto contract or `molecule.encryption=aes` for the streaming provider. Supply a 256-bit `ENCRYPTION_KEY` as 64 hex digits through your secret manager. A custom provider bean can load prior versions. Retain them until stored data has been re-encrypted. Rotation updates the in-memory keyring only.

The AES provider reads and writes `mol-aead-chunked-v2`. It verifies each chunk before releasing its bytes. Write to a temporary destination and publish only after `decryptStream` returns successfully, because truncation can be detected after earlier chunks were read. The Node AES package remains partial. Java rejects malformed hexadecimal input more strictly, and some parser error messages differ.

## Configuration reports

Inject `@molecule/api-secrets` to load the common definitions and metadata for selected adapters. `java/scripts/sync-secret-definitions.mjs` reads static TypeScript literals only. The generated catalog contains public descriptions and examples. Runtime values never belong in the catalog or in reports. `EnvSecrets` reads layers in order and writes only the final layer by atomic replacement. Java uses an application-local environment map for `syncToEnv` and `resolveAll` because the JVM does not support modifying process environment variables.

To use the Web Crypto session provider, set `molecule.jwt=webcrypto` and supply a random `JWT_SECRET` of at least 32 bytes. Keep `molecule.jwt=jsonwebtoken` for the default RSA provider. Switching algorithms invalidates existing tokens. The Java provider exposes synchronous operations and represents failed verification with `Optional.empty()`.

## Vector search

Set `molecule.ai-vector-store` to `memory`, `pgvector` or `chroma`. The pgvector bond uses the PostgreSQL data source and the `vector` extension. The Chroma bond uses `CHROMA_URL`, optional `CHROMA_API_KEY`, and optional tenant, database and collection prefix settings. Inject `@molecule/api-ai-rag-qa` and register an `Embeddings` implementation and a chat provider for grounded answers. The integration tests create isolated collections, exchange records with published npm clients, compare all three distance metrics, then remove the test collections.

## Contract coverage

The module list is generated from verified packages. For example, set `molecule.modules=@molecule/api-weather,@molecule/api-shipping` and supply each interface through a registration bean. The provider tests compare the exported methods, argument order, returned values, optional capabilities, and failure behavior with the pinned npm versions. Each vendor implementation has its own scorecard entry.

The workflow engine supports conditions, delays, actions, HTTP and AI prompts. Its default evaluator reads JSON values and rejects unknown expressions. Supply a custom predicate for other rules. It does not evaluate JavaScript. Only run trusted workflow definitions and use an HTTP client with an appropriate destination policy when inputs can influence outgoing URLs.

## Billing

Set `molecule.billing=true` and supply a `Billing.Settings` bean with tiers from `Billing.defineTiers` to enable `/api/billing/tiers`, `/status`, `/checkout`, `/cancel` and `/portal` under the same prefix. The tier list is public. The other routes resolve the signed-in user from the session. Supply a `Billing.Provider` in the settings or register a named `payments` bond. Without a checkout provider, tier responses omit purchasable IDs by returning `null`, and checkout returns 503 for a configured price.

### OAuth, uploads and language settings

Set `molecule.oauth.enabled=true` and enable each named provider with a property such as `molecule.oauth.gitlab=true`. Supply the corresponding provider settings and a single trusted `APP_ORIGIN`. Start login at `GET /api/users/oauth/gitlab`. The callback posts the code, server and state to `/api/users/log-in/oauth`. By default the state must match the five-minute HttpOnly cookie. The exchange uses the original PKCE verifier and redirect path. The current implementation stores the provider and subject in `molecule_oauth` and refuses automatic linking by email. Avatar synchronization, account merging and two-factor flows remain incomplete.

Select `molecule.uploads=filesystem` with a private `FILE_UPLOAD_PATH` or `molecule.uploads=s3` with an S3 endpoint, region, bucket and credentials. A `ServletMiddleware.UploadRoute` bean associates an HTTP method and path with a `BodyParser.UploadOptions` policy. The handler receives `body` and `uploads` request attributes. Configure Spring's multipart limits alongside the route limits. Use `Uploads.sendUpload` to serve stored bytes with the download and content security headers. The S3 implementation currently supports static credentials and basic object operations.

The default translator uses the core fallback behavior. Choose `molecule.i18n=simple` to resolve plural suffixes. A registered `LocaleCatalog` supplies the strings for each available language. Prefer an explicit locale on `I18n.Options` for request-specific translations since the provider's default locale belongs to the whole application.

Set `molecule.agent-transcript=autodetect` to choose the first matching reader. The Java readers parse supplied text locally. No client or model credentials are required. The `uptime` fetch provider is opt-in via `molecule.uptime=fetch` and rejects private network destinations by default.

## Delivery capture

For a local app, select `capture` for `molecule.channel`, `molecule.push-notifications`, `molecule.webhook`, `molecule.emails` or `molecule.sms`. The provider records deliveries through the activity sink. For example, set `molecule.activity=console` for local inspection with synthetic data.

To intercept existing providers after registration, set `molecule.activity-capture=true` and supply a trusted `MOLECULE_ACTIVITY_URL`. Without a URL the existing providers stay in place. Set `MOLECULE_ACTIVITY_MODE=tee` only when the underlying providers should also deliver the messages. Activity events can contain message bodies, recipients and push subscription data. Restrict access to the sink.

## Hosted services

Set `molecule.ai-embeddings=molecule`, `molecule.ai-summarization.molecule=true`, `molecule.web-content=molecule`, `molecule.ai-speech=molecule`, `molecule.ai-image-generation=molecule`, `molecule.geolocation=molecule`, `molecule.web-search=molecule`, `molecule.push-notifications=molecule` or `molecule.ai-decisions.molecule=true` to use a hosted service. Configure `MOLECULE_API_KEY` through the environment. The default endpoint is `https://api.molecule.dev/api/v1/services`. The broker sends the project key as a bearer token. Only override `MOLECULE_SERVICES_URL` with an endpoint you trust. Redirects are disabled. HTTP is limited to loopback addresses, private IPv4 addresses and local Docker hosts.

The broker contracts compare requests, validation failures and controlled responses to published npm providers. They do not establish live service availability. Run `node java/scripts/sync-broker.mjs --check` from the repository root to verify limits and guidance against the TypeScript source.

For document extraction, OCR, PDF rendering, image transforms, screenshot capture or uptime monitoring, set the matching `molecule.document-text`, `molecule.ocr`, `molecule.pdf`, `molecule.image`, `molecule.screenshots` or `molecule.uptime` property to `molecule`. The PDF provider reads page counts and metadata locally. Rendering, merging and watermarking transmit document contents to the configured endpoint.

## Two-factor sign-in

Enable `molecule.two-factor=otplib` to mount `POST /api/users/{id}/verify-two-factor`. The signed-in owner can post `{"action":"setup"}`, enroll the returned QR code in an authenticator and post `{"action":"enable","token":"…"}`. After enrollment the password sign-in endpoint returns HTTP 206 until the client supplies `twoFactorToken`. A successful verification consumes the time step atomically. Disabling requires a fresh code. OAuth sign-in is refused on enrolled accounts.

Treat enrollment responses, database files and backups as sensitive. The JDBC store persists pending and active TOTP secrets in `molecule_factors`. Protect the database with encryption at rest and restrict access. Keep the provider configured for as long as any enrolled account needs it.

## Database and workflow contracts

The MySQL 8.4 adapter uses a `mysql://` connection URL and enables ANSI identifier quoting per session. Use a dedicated schema and configure verified TLS for remote databases. Store operations bind JDBC `?` parameters. For single-row mutations MySQL reads the row back in the same transaction. The database comparisons run 96 published store cases per engine, plus rollback checks for user accounts, factors, sessions and comments.

`GithubActions` returns independent Jackson trees for standard workflows and reusable steps. Use `workflow("ci")`, `projectCi(true, true)` or `mobileRelease(options)`, then `generateWorkflow(tree)` to emit YAML. Only supply trusted workflow definitions. The CI sync script checks the templates against the TypeScript factories.

## Exchange rates and weather

Select `molecule.fx-rates=ecb` or `openexchange` (requires `OPENEXCHANGE_APP_ID`). Each adapter maintains a local cache and can use the configured cache bond. ECB historical requests use the latest published day on or before the requested day in the 90-day feed.

Select `molecule.weather=open-meteo` or `openweather`. The latter requires `OPENWEATHER_API_KEY`. For offset-free timestamps set the JVM and Node default timezones consistently. Conformance tests exercise deterministic fixtures, including real loopback requests for exchange rates. These tests do not check vendor account access.

## Bookmarks and reactions

Enable `molecule.bookmarks=true` for the authenticated collection at `/api/bookmarks`. Bookmarks are private to each session owner. Adding the same resource twice returns the original bookmark. Enable `molecule.reactions=true` for `/api/{resourceType}/{resourceId}/reactions`. Summary reads are public by default. For private resources register a `Reactions.Policy` with `registerReactionResourceAccessPolicy` before serving requests. Once a policy exists, unregistered resource types are denied unless a wildcard policy authorizes them. Writes require authentication. The JDBC adapter keeps these records in `molecule_bookmarks` and `molecule_reactions`.

Enable `molecule.follows=true` for `/api/follow/{targetType}/{targetId}`, the signed-in following list, follow checks and public follower lists. The npm comparison covers 112 requests across these three resources on both PostgreSQL and SQLite.

Add `@molecule/api-leaderboard` to `molecule.modules` for the `Leaderboard` bean. It uses UTC calendar windows, scoped events and competition ranking. The SQLite conformance test compares 720 computed boards and exercises repeated rollups and event deletion against the published implementation.

## User preferences and reputation

Enable `molecule.notifications-preferences=true` for authenticated `GET` and `PUT` at `/api/me/notification-preferences`. The session determines the owner. Updates merge boolean email, SMS, push and in-app settings per notification type. Missing settings default to enabled. The contract test runs the published handlers on PostgreSQL with their original JSONB schema and compares Spring responses with SQLite and PostgreSQL storage.

Enable `molecule.reputation=true` for public reputation scores and badges under `/api/users/{id}`. Score events and badge writes are service methods. Java records the score update and event in one transaction and selects the score by `userId`. The published service calls `updateById` for subsequent events although the schema uses `userId` as its key, so repeated score updates have Java-only coverage.

Enable `molecule.streak=true` for the authenticated streak and freeze endpoints. A `Streaks.Resolver` can override the default 24-hour window and freeze allowance per user and activity. Updates compare the previous streak state before writing to prevent lost updates. The contract test compares calculations, SQLite persistence and HTTP responses against the published package.

Use `molecule.crypto-prices=coingecko` or `coinmarketcap` and `molecule.equity-prices=alpha-vantage`, `iex` or `polygon` to select market data providers. Supply the corresponding environment key (`COINGECKO_API_KEY`, `COINMARKETCAP_API_KEY`, `ALPHA_VANTAGE_API_KEY`, `IEX_API_KEY` or `POLYGON_API_KEY`). CoinGecko uses the public service when the key is absent. The npm comparisons exercise controlled vendor responses and request construction. They do not establish availability of the external services.

`PodcastFeed` and `Syndication` serialize podcast RSS, RSS 2.0, Atom and JSON Feed and provide HTTP handler functions. `FeedReader` supports those formats and RDF but rejects XML document types, external entities and deeply nested XML. Error messages and malformed documents may differ from the npm parser. Treat parsed markup as untrusted even after the package's lightweight HTML cleanup.

`RoomMembership` persists room owners and guests separately from WebSocket presence. Use `assertCanAct` before acting on a user's behalf. The broadcast and subscription functions operate on the supplied channel and do not establish caller identity. The contract test exercises membership changes against SQLite and dispatch through a controlled transport. The WebSocket transport has a separate live test.

For local billing tests, `molecule.payments=capture` registers an in-memory checkout simulator under the named `payments` bond (default name `stripe`). This registration is disabled in production. It simulates checkout and setup intents, payment methods, renewal, refunds, cancellation and portals without sending a charge. `PaymentEvents` requires an explicit signing key. The adapter is partial because the complete operation and webhook delivery logs and vendor event builder are outstanding.

Select `molecule.payments=apple` or `revenuecat` for receipt verification via the named `Billing.Provider`. The App Store adapter verifies signed transaction and renewal data with the pinned Apple Root CA G3. Configure `APPLE_IAP_BUNDLE_ID` for V2 notifications. The RevenueCat adapter authenticates webhook bytes with the configured authorization header, HMAC signature or both. The tests use generated certificates and controlled HTTP responses. They do not submit real purchases or exercise vendor accounts.

Select `molecule.payments=google` for Google Play receipt verification and purchase acknowledgement. Authenticate the Google Cloud Pub/Sub push token and verify its intended audience and service account in the receiving application before calling `parseNotification`. The decoder checks package and product details but cannot authenticate the HTTP sender. The contract test uses an ephemeral RSA key and a simulated Android Publisher transport.

Set `molecule.payments=paypal` and configure `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` and `PAYPAL_WEBHOOK_ID`. PayPal defaults to its sandbox. Set `PAYPAL_BASE_URL` explicitly for production. Register `Payments.Records` as `paymentRecords` to look up existing subscriptions for revision and cancellation. Order verification can capture an approved order. Confirm that the returned order belongs to the authenticated user and matches the expected product and amount before granting access. The contract suite uses simulated purchases and a local HTTP server.

Use `molecule.payments=stripe` for Stripe billing and Connect. Supply the Stripe secret key and configure distinct webhook signing secrets for platform and Connect events. Implement both `Payments.Records` lookups to support existing subscription changes and customer portal sessions. The Stripe contract compares the published SDK's generated requests and outputs against synthetic responses. Live processing, failure telemetry and exact SDK retry behavior remain unverified. Java rejects signatures more than five minutes in the future as well as stale signatures.

`PayrollTax` follows the published US tables for 2024 and 2025. Specify a supported year. The package rejects unsupported years, including 2026. State calculator overrides are local to the Java object. The drift script extracts the source rates and brackets, and the published-package comparison checks every output field and the digest of 11,200 cases.

`Smtp.connectSmtp` uses Jakarta Mail and supports password or XOAUTH2 authentication. Use implicit TLS or require STARTTLS when authenticating. Pass only trusted local attachment paths. The Mailpit test compares deliveries from both runtimes. Separate greeting timeout behavior, live authenticated TLS sessions and provider-specific errors remain open.

Choose `molecule.geolocation=google`, `mapbox`, `nominatim`, `photon` or `molecule`. The Google and Mapbox adapters require `GOOGLE_MAPS_API_KEY` and `MAPBOX_ACCESS_TOKEN` respectively. Configure `NOMINATIM_USER_AGENT` with an identifying application name and follow the selected service's usage policy. The 624 published-package cases use simulated HTTP responses.

Use `molecule.ai-classification.llm=true`, `molecule.ai-rag.llm=true`, `molecule.ai-summarization.llm=true` or `molecule.ai-translation=llm` alongside a chat provider. Retrieval also requires embeddings and a vector store. Scripted chat events exercise prompt content, retries, token accounting and malformed output handling without billing a model provider. The translation adapter follows the npm fallback for malformed retries, which can return a masked string. Check placeholders before publishing translated content.

`molecule.ocr=llm` and `molecule.ai-decisions.llm=true` use the configured chat provider. Use a vision-capable model for images. The fixture checks the encoded request for nine endpoint configurations using a simulated transport. It never asks an external model to assess results.

## Owner-scoped data and previews

Enable `molecule.addresses=true` for `/api/addresses` and `molecule.tasks=true` for `/api/tasks`. The address routes manage separate shipping and billing defaults. The task routes support completion, recurrence, parent and date filters, and reordering. Both look up the owner from the session. `ResourceRateLimit` uses a route scope plus an authenticated actor or client IP. It logs missing or unavailable providers and lets requests proceed in those cases, following the TypeScript middleware. Use additional controls where an application must reject requests during limiter outages.

Enable `molecule.journal=true` for `/api/journal/entries`, `/api/journal/streak` and `/api/journal/export/{format}`. With `molecule.encryption=aes` and a 64-digit hexadecimal `ENCRYPTION_KEY`, the journal stores only encrypted body text. The TypeScript implementation also keeps a plaintext copy. Without an encryption bond, new entries use plaintext. Titles, tags, prompts and mood data are outside body encryption. Protect the database, backups, key material and decrypted exports.

Enable `molecule.link-preview=true` or `molecule.oembed=true` and inject `LinkPreview` or `OEmbed`. Fetches use a byte limit and a redirect limit. Private addresses are blocked by default and each connection uses a checked address. Keep the private-network override disabled for untrusted input. Treat all returned HTML as untrusted. Use a sandbox for embedded content.

Set `molecule.text-provenance=overlap` to compare paragraphs with user prompts, assistant turns and file writes. The result measures shared text. It cannot establish authorship without the relevant transcript.

## Messaging

Select `molecule.channel` from `capture`, `discord`, `messenger`, `slack`, `telegram` or `whatsapp`. To register another provider by name, set its flag, such as `molecule.channel.telegram=true`. Resolve providers with `MessagingChannel.providers(registry)`. Verify the raw request bytes and headers before parsing an inbound event. Telegram uses a shared header token. Discord, Messenger, Slack and WhatsApp use signed payloads. Application code is responsible for handling duplicate deliveries.

| Provider  | Required settings for sending and verification                                                     |
| --------- | -------------------------------------------------------------------------------------------------- |
| Discord   | `CHANNEL_DISCORD_BOT_TOKEN`, `CHANNEL_DISCORD_PUBLIC_KEY`                                          |
| Messenger | `CHANNEL_MESSENGER_PAGE_ACCESS_TOKEN`, `CHANNEL_MESSENGER_APP_SECRET`                              |
| Slack     | `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`                                                          |
| Telegram  | `CHANNEL_TELEGRAM_BOT_TOKEN`, `CHANNEL_TELEGRAM_WEBHOOK_SECRET`                                    |
| WhatsApp  | `CHANNEL_WHATSAPP_ACCESS_TOKEN`, `CHANNEL_WHATSAPP_PHONE_NUMBER_ID`, `CHANNEL_WHATSAPP_APP_SECRET` |

The contract tests use synthetic messages, temporary keys and simulated HTTP responses. They do not deliver messages to real recipients.

## Email delivery

Choose the provider with `molecule.emails` and inject the `Emails` service. Applications may replace the configured transport with an `Emails.Transport` bean.

- `sendgrid` reads `SENDGRID_API_KEY`. Set `SENDGRID_TEST_MODE=true` to request sandbox delivery.
- `resend` reads `RESEND_API_KEY` and falls back to `RESEND_FROM` for the sender. Both JSON adapters accept in-memory attachments via `ByteArrayInputStream`.
- `mailgun` reads `MAILGUN_DOMAIN` and `MAILGUN_API_KEY`. Sandbox domains and `MAILGUN_TEST_MODE=true` request test mode. This adapter reports a rejected sandbox request as an error even when the TypeScript adapter synthesizes a successful result.
- `sendmail` invokes `SENDMAIL_PATH` or `/usr/sbin/sendmail` directly. Configure a trusted absolute path. The message includes blind recipients in its delivery envelope and omits the Bcc header.
- `ses` uses the AWS SDK credential chain and `AWS_SES_REGION`, which defaults to `us-east-1`. The tests use temporary loopback endpoints and fixture credentials. They do not send mail through an AWS account.

Choose `molecule.emails-inbound=mailgun` to parse received messages. Call `verifySignature` before parsing and use a separate `MAILGUN_WEBHOOK_SIGNING_KEY`. The adapter falls back to `MAILGUN_API_KEY` when the signing key is absent. The default timestamp window is 300 seconds. Deduplicate tokens within that window before invoking any business action. Replies use the application's outbound transport. The SES and sendmail adapters include threading headers.

Choose `molecule.queue=sqs` to use AWS SQS with the default credential chain. Specify `AWS_REGION` or use the default `us-east-1`. Queue URLs are looked up on first use. Call `createQueue` explicitly or enable `molecule.sqs.auto-create=true` to create missing queues on lookup. Configure production queues and dead-letter policies before starting the application. The contract test compares signed requests to a loopback endpoint, including FIFO deduplication, batches, receive limits and acknowledgment.

Select `molecule.audit=database` to write audit events through the database store. Spring creates `audit_log` by default. Set `AUDIT_TABLE_NAME` to choose another table. Queries sort by descending timestamp and ID. CSV and JSON exports ignore page settings and use the store’s default limit of 10,000 rows.

Select `molecule.webhook=http` for concurrent POST delivery with a stable delivery key, or `queue` for immediate acceptance and exponential retry delays. Both keep registrations and history in memory. An application must register its listeners again on restart. The transport signs the exact UTF-8 body with HMAC-SHA256, requires a public destination and disables redirects. Custom providers can supply a `WebhookDeliveryService.Config` bean argument directly when constructing the service.

Use `molecule.notification-center=database` to store per-user notifications and channel preferences in `notifications` and `notification_preferences`. The separate notification preferences resource keeps its own schema. Bulk sends share a transaction on Spring JDBC.

Select `molecule.web-search=brave` with `BRAVE_SEARCH_API_KEY` for web search. Set `molecule.content-classifier=openai` with `OPENAI_API_KEY` or `molecule.content-classifier=molecule` with `MOLECULE_API_KEY` to classify text or images. Use `ContentClassifier.require(registry)` to retrieve the configured classifier. Contract tests use synthetic responses and never send user content to these services.

For `molecule.emails-inbound=agentmail`, configure `AGENTMAIL_WEBHOOK_SECRET` and `AGENTMAIL_API_KEY`. Set `AGENTMAIL_INBOX_ID` to scope incoming messages and allow replies across application restarts. Downloads require public HTTPS, do not follow redirects and are limited to 32 MiB per file.

For `molecule.emails-inbound=ses`, pin `AWS_SES_INBOUND_TOPIC_ARN` or `AWS_SES_INBOUND_ACCOUNT_ID`. Either matching pin is sufficient if both are set. Verification rejects missing pins. The SNS certificate must use HTTPS on port 443 and pass its validity check. Subscription confirmations are returned to the application without visiting the confirmation URL.

Always verify the signature against the original bytes before parsing the message, downloading attachments or sending replies.
