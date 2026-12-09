# Molecule API for Python

The Python runtime composes ASGI applications from the same package IDs and resource schemas as the TypeScript API. The [parity scorecard](PARITY.md) records the current implementation and evidence for each package.

Run the contract suite with `uv run --locked --all-extras pytest` from this directory. Set `MOLECULE_TEST_POSTGRESQL_URL` and `MOLECULE_TEST_REDIS_URL` to disposable services for the live provider cases. SQLite tests use temporary databases.

Set `MOLECULE_TEST_MEILISEARCH_URL` to a disposable Meilisearch service to run the live search contract. Set `MEILISEARCH_URL` and, for authenticated deployments, `MEILISEARCH_API_KEY` when using the bond in a project.

Set `MOLECULE_TEST_TYPESENSE_URL` and `MOLECULE_TEST_TYPESENSE_KEY` for the authenticated Typesense contract. Application configuration uses `TYPESENSE_HOST`, `TYPESENSE_PORT`, `TYPESENSE_PROTOCOL`, and `TYPESENSE_API_KEY`.

Set `MOLECULE_TEST_ELASTICSEARCH_URL` for the live Elasticsearch contract. Application configuration uses `ELASTICSEARCH_URL` and either `ELASTICSEARCH_API_KEY` or `ELASTICSEARCH_USERNAME` and `ELASTICSEARCH_PASSWORD` when the service requires authentication.

Run `python3 scripts/parity.py --check` from this directory to verify that the generated scorecard, package inventory, and bundled resource DDL match the source checkout. Run it without `--check` after updating the evidence or source inventory.

The live Playwright receipt records SQLite and PostgreSQL React user journeys, the connected service matrix, and results from the generated app's own Playwright suite. The GitHub receipt records authenticated lookups in the two public repositories. [Chromium receipt](evidence/browser-e2e.json) · [GitHub receipt](evidence/vendor-github.json)

Run `node scripts/sync-locales.mjs --check` to compare every bundled locale dictionary with its public TypeScript export. The `molecule_api.locales` module reads these bundles by Molecule capability ID and language tag.

The [mlcl draft](https://github.com/molecule-dev/mlcl/pull/1) exercises the installed Python runtime against the unchanged published Molecule auth client. Its verification covers `mlcl create`, `add --inject`, `swap`, and `check` on SQLite and live PostgreSQL.

Comment routes require an authenticated author by default. Set `MOLECULE_ALLOW_GUEST_COMMENTS=1` to accept a guest display name on comment creation. When Article is selected, its policy allows reactions and comments on published articles and limits draft attachments to the article author. The rate-limit bond applies separate budgets to comment creation and editing or deletion.

Select the body parser and filesystem upload bonds to receive multipart files in a custom route. Use `receive_uploads` as a FastAPI dependency and `send_upload` for download responses. Filesystem uploads use `FILE_UPLOAD_PATH` when configured and store files by their generated IDs.

Use `Queues(app.state.bonds)` for application queues. The Redis bond reads `REDIS_URL` or the individual `REDIS_HOST`, `REDIS_PORT`, and `REDIS_PASSWORD` settings. It uses the TypeScript bond's BullMQ prefix and message envelope, including support for older jobs with a raw payload. For leased delivery in Redis, use `subscribe`; `receive` peeks at waiting jobs. Queue readiness is available through the provider's `ping` method.

Use `RABBITMQ_URL` for the RabbitMQ bond and `AWS_REGION` with the standard AWS credential chain for the SQS bond. RabbitMQ subscribes over AMQP and restores consumers after reconnecting. Create SQS queues before sending, or opt into automatic creation by constructing `SQSQueues(auto_create=True)`. To run both broker contracts locally, set `MOLECULE_TEST_RABBITMQ_URL` to a disposable RabbitMQ instance and `MOLECULE_TEST_SQS_ENDPOINT` to a disposable ElasticMQ server.

Select the ASGI process lifecycle bond to enable readiness and liveness reports, warm-up, and ordered teardown. Register checks and hooks through `ProcessLifecycle(app.state.bonds)`. Async startup steps settle before consecutive readiness probes can pass, and queue connectivity is reported as a noncritical dependency. Uvicorn owns signal handling and listener shutdown.

Use `Webhooks(app.state.bonds)` for webhook registration and delivery. The capture bond records dispatches through the configured activity sink. The HTTP bond returns the receiver's status, and the in-process queue bond returns an acceptance receipt with a delivery ID for looking up the final status. Both send signed JSON to public destinations and reserve the delivery and signature headers. The queue bond exposes `drain()` for callers that need to wait for its accepted jobs before shutdown.

Use `Cron(app.state.bonds)` to schedule async handlers. The local provider supports five or six cron fields and uses UTC by default. The BullMQ provider reads the Redis settings used by the queue bond, persists schedules by job name, and shares pause state between workers. Register each handler during application startup so workers can execute its persisted schedule after a restart.

Use `SMS(app.state.bonds)` to send messages, submit batches, and look up delivery status where supported. The capture bond records development sends through the activity sink. The Twilio and Vonage bonds read their account, credential, and sender settings from the environment, and Vonage delivery tracking uses `callbackUrl` receipts.

Select the notification inbox resource and database notification-center bond for owner-scoped reads, preferences, and unread counts. Create inbox records through `NotificationCenter(app.state.bonds)`. The per-event preferences resource also exposes `/api/me/notification-preferences` for applications that gate email, push, SMS, or inbox delivery by event type.

Use `Notifications(app.state.bonds).notify_all(...)` to send through named outbound channels. The Slack and webhook bonds may be active together. Configure their destination URLs through `NOTIFICATIONS_SLACK_WEBHOOK_URL` and `NOTIFICATIONS_WEBHOOK_URL`. Set `NOTIFICATIONS_WEBHOOK_SECRET` to sign webhook notifications.

Use `Channels(app.state.bonds)` for Slack, Telegram, Discord, Messenger, and WhatsApp messaging. Choose a provider by name to send or normalize incoming messages, and verify webhook authenticity against the raw body before parsing it. The capture bond records local development sends through the activity sink.

Use `Logs(app.state.bonds)` to send logs through the selected console, loglevel, Pino, or Winston bond. `LOG_LEVEL` sets the application's minimum level. Structured output masks fields such as authorization headers and passwords, and records the exception type. A selected logger also receives sanitized unhandled request errors from the ASGI server.

Select the Axiom analytics bond to track, identify, and record page views through `Analytics(app.state.bonds)`. Select the Axiom logger to mirror entries at or above its configured level while retaining local console output. Both use `AXIOM_TOKEN` and `AXIOM_DATASET`, with `AXIOM_ORG_ID` and `AXIOM_EDGE_URL` available for personal tokens and regional ingest. The ASGI lifespan drains queued records on shutdown within the bond's deadline.

Select the HTTP analytics bond with `MOLECULE_ANALYTICS_URL` for first-party JSON delivery. The Mixpanel bond uses `MIXPANEL_TOKEN` and sends events immediately. The PostHog bond uses `POSTHOG_API_KEY` and batches events before delivery. Set `POSTHOG_HOST` for a regional or self-hosted instance. The Mixpanel and PostHog group types default to `company`.

Select the AES encryption bond for authenticated fields through `Encryption(app.state.bonds)`. Configure `ENCRYPTION_KEY` as 64 hexadecimal characters. The same key and context can open fields and `mol-aead-chunked-v2` archives written by the TypeScript or Python bond. To decrypt older versions after a restart, construct the bond with the current `key_version` and the retained `prior_keys` from your secret store.

Select the console error tracker to write structured diagnostic events through the application logger, or the Sentry tracker with `SENTRY_DSN` to deliver buffered error events. Use `ErrorTracking(app.state.bonds)` for explicit reports. The FastAPI adapter also reports unhandled requests with their route template and exception type.

Select the default monitoring bond and register database, cache, HTTP, bond, or custom health checks on `Monitoring(app.state.bonds).get_provider()`. `run_all()` runs checks in parallel and returns the aggregate status, check timings, and the latest result for each check.

Select PostgreSQL instance leadership to run singleton work through `InstanceLeadership(app.state.bonds)`. Each contender uses a dedicated PostgreSQL session from `DATABASE_URL`. Register `on_acquired` and `on_lost` hooks to start and stop leader-only work, and use an application shutdown hook to stop it before intentionally releasing leadership. Configure a separate advisory lock ID for each group of contenders that shares a database.

Select the schema tenancy bond for an in-memory tenant registry and request-local tenant context through `Tenancy(app.state.bonds)`. Mount the middleware with a resolver that authorizes the requested tenant against the authenticated principal. Apply the tenant ID from `get_tenant()` in the application's data queries.

Select a named OAuth provider with the User resource to enable `/api/users/oauth/{provider}` and `/api/users/log-in/oauth`. Configure `APP_ORIGIN` and register the site's callback paths with the OAuth vendor. The GitHub bond uses `OAUTH_GITHUB_CLIENT_ID` and `OAUTH_GITHUB_CLIENT_SECRET`. The API binds the provider, redirect URI, and PKCE verifier to the login flow and establishes a standard device-backed session after verification.

Google, GitLab, Microsoft, and X use the same named OAuth registration. Set the corresponding `OAUTH_GOOGLE_*`, `OAUTH_GITLAB_*`, `OAUTH_MICROSOFT_*`, or `OAUTH_TWITTER_*` client ID and secret pair. For a Microsoft deployment restricted to one Entra tenant, also set `OAUTH_MICROSOFT_TENANT_ID`.

Discord, Facebook, and LinkedIn use the `OAUTH_DISCORD_*`, `OAUTH_FACEBOOK_*`, and `OAUTH_LINKEDIN_*` client ID and secret pairs. Discord sends the PKCE challenge and verifier to the vendor. Facebook Login and LinkedIn's confidential web flow use the client secret for code exchange. LinkedIn requires the Sign In with LinkedIn using OpenID Connect product. Facebook Graph does not attest email verification, so its reported email stays unverified.

`tests/test_oauth_social_providers.py` exercises these providers on loopback. With a vendor's client ID and secret configured, it also checks the live token endpoint. For a successful live exchange, supply a fresh `MOLECULE_TEST_OAUTH_<PROVIDER>_CODE` and its matching `MOLECULE_TEST_OAUTH_<PROVIDER>_REDIRECT_URI` (or `APP_ORIGIN`). For a Discord PKCE grant, also set `MOLECULE_TEST_OAUTH_DISCORD_CODE_VERIFIER`.

Sign in with Apple uses `OAUTH_APPLE_CLIENT_ID`, `OAUTH_APPLE_TEAM_ID`, `OAUTH_APPLE_KEY_ID`, and `OAUTH_APPLE_PRIVATE_KEY`. Register a callback that accepts Apple's `form_post` response and forwards the authorization code and state to the User resource. The Apple and Microsoft bonds also provide token refresh and signed ID-token verification.

Define the application's tiers with `define_tiers` and bond the registry through `Entitlements(app.state.bonds).set_provider(...)`. Attach `require_category`, `require_category_at_least`, and `enforce_limit` as FastAPI dependencies to protect routes using the user's session and stored plan. The cache respects subscription expiry. Invalidate the affected user's entry after committing a plan change. Applications with a separate anonymous user store can supply a `PlanCache` that reads its `isAnonymous` field.

Use `Payments(app.state.bonds)` to select a named payment provider. The development capture bond registers as `stripe` and simulates checkout, subscription changes, cancellations, refunds, and saved cards in an app-local ledger. It produces Stripe-format signed webhooks. Configure `PAYMENTS_CAPTURE_WEBHOOK_SECRET` when multiple local processes need to share signing and verification. A capture instance otherwise generates its own signing key at startup.

Select the Payment and User resources with a named payment bond to enable plan changes, receipt or subscription verification, a billing portal, and provider notifications. Register the application's product and price IDs through the `plans` bond. On a successful verification, the API records the transaction owner and the user's plan in one database transaction. For server-to-server notifications, configure `PAYMENT_NOTIFICATION_SECRET` and pass it through the `X-Payment-Notification-Secret` header.

Select the Stripe payment bond for hosted checkout and its billing portal. Set `STRIPE_SECRET_KEY` for API operations and `STRIPE_WEBHOOK_SECRET` for the notification endpoint. Checkout sends the buyer back to `APP_ORIGIN` and ties the Stripe session to the user's account. The bond uses the recorded Stripe customer for plan changes, period-end cancellation, and the portal.

The RevenueCat bond reads entitlements with `REVENUECAT_SECRET_API_KEY`. It uses the authenticated Molecule user ID as the RevenueCat App User ID by default. Applications with a separate account mapping can supply a trusted `subscriber_id` resolver at startup. The webhook accepts the configured `REVENUECAT_WEBHOOK_AUTHORIZATION` and `REVENUECAT_WEBHOOK_SIGNING_SECRET` and requires both checks when both are configured. Opt in to sandbox purchases with `REVENUECAT_ALLOW_SANDBOX=true` in development.

Use the PayPal bond with `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, and `PAYPAL_WEBHOOK_ID`. Its API endpoint defaults to the sandbox. Set `PAYPAL_BASE_URL=https://api-m.paypal.com` when using live credentials. The User route verifies approved subscriptions and one-time orders, and checks account ownership before capturing an order.

The Google Play bond uses `GOOGLE_API_SERVICE_KEY_OBJECT` and `GOOGLE_PLAY_PACKAGE_NAME` to verify purchases with Android Publisher. It acknowledges verified subscriptions and checks Pub/Sub notifications against the authoritative purchase. Paid-through cancellations retain access through the verified expiry. Renewals preserve the recorded account when Google issues a new order ID.

The Apple in-app purchase bond uses `APPLE_SHARED_SECRET` to verify App Store receipts. Set `APPLE_IAP_BUNDLE_ID` to tie V2 notifications to the app. Their nested ES256 payloads are verified against Apple Root CA G3. Set `APPLE_ALLOW_SANDBOX_RECEIPTS=true` for local receipt and notification testing.

Select the saved payment-method resource to issue SetupIntents and manage cards under `/api/me/payment-methods`. After the provider confirms a card, the server-side `payment-method` bond checks that the card belongs to the account's recorded customer before attaching it. Setup responses carry the provider's client secret and use `Cache-Control: no-store`.

Use `check_password` for a Have I Been Pwned lookup. The utility sends the five-character digest prefix and compares the remaining characters locally. Padded responses and the application's cache provider are supported.

Use `AgentTranscripts(app.state.bonds)` to normalize a transcript with the selected reader. The Markdown chat reader recognizes heading, bold, and plain speaker labels outside code fences. The overlap bond compares the supplied transcript turns and file writes against document paragraphs through `TextProvenance(app.state.bonds)`.

The Codex and Claude Code readers accept both their JSONL logs and their exported conversations. They combine assistant prose with the file changes recorded in the export and skip harness-injected messages when the original format identifies them.

The Cursor reader accepts Export Chat Markdown from different locales. The Molecule IDE reader accepts stored JSON conversations and records file writes and edits, including incomplete writes when the export elides the file content.

The Aider, VS Code Chat, OpenCode, Cline, and Roo Code readers preserve the prompts and file edits recorded in their exports, along with model metadata when the format includes it.

The Gemini CLI reader replays session rewinds and recognizes saved checkpoints. The Pi reader follows the active branch of a session or reads its JSON event stream. Select the autodetect bond to choose among the harness-specific readers and fall back to Markdown chat.

Select the XML sitemap bond and use `Sitemaps(app.state.bonds)` to generate a sitemap, sitemap index, RSS feed, or Atom feed. The renderer supports stylesheets, alternate language URLs, and image metadata.

Select the request analytics middleware with an analytics provider to record `api.request` events for completed responses. Events contain the HTTP method, route template, status, and timing. The default exclusion is `/health`.

Use `fingerprint_error` and `group_errors` to aggregate V8 and Firefox stack traces using the same group identifiers as the TypeScript utility.

Select a scheduler bond and register interval tasks through `Scheduler(app.state.bonds)`. Call `start()` from the application event loop. The default bond runs timers locally. The PostgreSQL bond uses `DATABASE_URL` and per-task advisory locks shared with TypeScript. The Cloudflare bond runs tasks when the Worker's scheduled handler calls `run_due_tasks()`. Scheduler diagnostics report exception class names. `stop()` disarms timers and the application's provider shutdown closes PostgreSQL sessions.

Select the billing-routes middleware with the User and Payment resources to serve `/api/billing/tiers`, `/status`, `/checkout`, `/cancel`, and `/portal`. Supply `BillingRoutesOptions(tiers=define_tiers(...))` with the application's ordered tiers and provider price IDs. The generated default tier is free. The pricing table is public. The other routes use the application's device-backed session and the selected payment provider.

Select the generic external OAuth client and use `OAuthClients(app.state.bonds)` to authorize an application with an external service. It supports PKCE, form or Basic client authentication, access token refresh, authenticated resource requests, and revocation. HTTP diagnostics exclude provider response bodies and credential-bearing requests use the configured endpoint without following redirects.

Use `PushNotifications(app.state.bonds)` to send a notification or load the public VAPID key. The capture bond records outcomes and delivery options and omits subscription credentials and private endpoint paths.

The hosted Molecule push bond uses `MOLECULE_API_KEY` with a broker push scope and optionally `MOLECULE_SERVICES_URL`. Fetch the browser's VAPID public key with `fetch_public_key()`. A delivery status of 404 or 410 is reported as a failed subscription so the application can remove it.

The direct Web Push bond uses `VAPID_EMAIL`, `VAPID_PUBLIC_KEY`, and `VAPID_PRIVATE_KEY`, or a VAPID configuration supplied by the application. It encrypts push payloads with RFC 8291 and sends to public HTTPS subscriptions with TTL, urgency, and topic options.

Select the activity-capture package and configure `MOLECULE_ACTIVITY_URL` to record bonded email, SMS, webhook, channel, and push operations. Capture mode intercepts the send. `MOLECULE_ACTIVITY_MODE=tee` delivers through the configured provider and records the outcome.

Select the default upstream balancer and call `UpstreamBalancer(app.state.bonds)` to rotate among members per hostname, temporarily skip unhealthy members, and avoid the original member on retry. The caller reports failures, recovery, and draining through the same registry.

Select the CSV import-export bond and call `ImportExport(app.state.bonds)` with a resource table name. It uses the application's existing SQLite or PostgreSQL store for CSV and JSON imports and for CSV, JSON, and XML spreadsheet exports. CSV fields arrive as strings. Use `ImportOptions.validate_row` to convert fields that need PostgreSQL numeric or other typed values, or supply typed JSON rows. Job status lives in the running application, and row error messages report exception types.

Use `Uptime(app.state.bonds).probe(...)` for a GET or HEAD health check with optional status, response text, and latency expectations. The fetch bond verifies public addresses on each connection, includes final TLS certificate details, and applies one deadline across redirects and the response body. Enable private targets only for application-owned endpoints. Hosted uptime uses `MOLECULE_API_KEY` and also supports scheduling, listing, viewing history, and removing the project's monitors. The Python bonds reject credentials embedded in probe URLs and keep connection error details out of diagnostics.

Use `WebSearch(app.state.bonds).search(query, options)` to get ranked titles, URLs, and descriptions. Configure `BRAVE_SEARCH_API_KEY` for direct Brave Search, or `MOLECULE_API_KEY` for the hosted provider. Options include `count`, `country`, and `searchLang`. Both bonds report rate limits without exposing upstream response bodies or forwarding authenticated requests through redirects.

Use `WebContent(app.state.bonds).fetch_content(...)` for a URL or `extract_content(...)` for HTML you already have. The local Readability bond uses the `web-content` extra for Markdown tables and headings, plain text, and optional deduplicated link collection. Its Python article scoring and Markdown formatting can differ from the TypeScript provider. The local fetch accepts identity-encoded responses and verifies the public destination on every connection. Use the hosted bond with `MOLECULE_API_KEY` for browser rendering and `settleMs`.

Use `Calendar(app.state.bonds)` to list calendars and events, create or update events, delete events, and compute free windows across calendars. Pass the user's `accessToken`, `refreshToken`, and optional `expiresAt` in epoch milliseconds. Persist the returned credentials when a bond refreshes the token. The Google or Microsoft OAuth client ID and secret configure the corresponding refresh endpoint. Diagnoses report the operation and HTTP status without upstream bodies.

Use `AITranslation(app.state.bonds)` for translation, supported languages, and usage. DeepL and Google batch requests and protect literals before sending text. Amazon uses the AWS credential chain and protects literals with indexed markers. The Molecule hosted bond uses `MOLECULE_API_KEY`. The MADLAD bond uses `MADLAD_BASE_URL` and an optional `MADLAD_API_KEY`, retries only the texts whose placeholders changed, and translates text around the placeholders as a fallback. The MADLAD bond uses the `i18n` extra for language names.

Bond model providers through `AI(app.state.bonds)` and select by name when several are configured. An explicit default applies across named providers. The language-model translation bond uses the app's default AI provider and the optional `LLM_TRANSLATION_MODEL`. It retries malformed batches or missing placeholders and returns the original text when the model cannot preserve a protected literal.

The local model bond uses `LOCAL_AI_BASE_URL` with an optional `LOCAL_AI_API_KEY` and `LOCAL_AI_MODEL`. OpenAI uses `OPENAI_API_KEY` and selects Responses on the official host. Set `OPENAI_BASE_URL` for a compatible endpoint, or `OPENAI_API_MODE` to select Responses or Chat Completions explicitly. Consume `chat()` as an async stream of text, thinking, tool requests, usage, and completion events. Tool requests are returned with their arguments so the application can execute its own registered helpers.

The xAI, DashScope, MiniMax, Zhipu, Moonshot, and DeepSeek chat bonds share the compatible transport. They map model IDs and thinking options to each vendor's request fields. Configure the selected provider's key and optional endpoint override. The Python transport applies bounded retries and reports HTTP status without including the provider's raw error body.

The Google bond uses `GOOGLE_AI_API_KEY` and Gemini's native generateContent methods. It sends the key in a header and carries model-provided tool signatures through conversation history. The Anthropic bond uses `ANTHROPIC_API_KEY` and the native Messages API, including cache controls, adaptive and budget-based thinking, fast mode, and streamed tool arguments.

Select a Mailgun, SendGrid, Amazon SES, or sendmail transport through `Emails(app.state.bonds)`. Mailgun uses `MAILGUN_API_KEY` and `MAILGUN_DOMAIN`. SendGrid uses `SENDGRID_API_KEY`. Enable the relay's test mode with `MAILGUN_TEST_MODE=true` or `SENDGRID_TEST_MODE=true`. SES uses the AWS credential chain and `AWS_SES_REGION`. The sendmail transport runs the executable selected by `SENDMAIL_PATH`.

Use `connect_smtp` to send through a configured SMTP relay. It supports implicit TLS, STARTTLS, password and XOAUTH2 authentication, separate recipient outcomes, attachments, and additional headers. SMTP errors expose stable codes and numeric server statuses.
