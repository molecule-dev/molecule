# PHP backend

This Laravel application uses PHP 8.4 and Composer 2. Run these commands from this directory with Node 24, Python 3 and the PHP extensions listed in the php-parity workflow.

```sh
composer install
npm ci --prefix tests/published --ignore-scripts
npm ci --prefix integration/published --ignore-scripts
npm rebuild --prefix integration/published better-sqlite3
composer check
for script in scripts/*.mjs; do node "$script" --check || exit 1; done
python3 scripts/parity.py --check
```

The parity inventory uses the repository's API workspaces. Each evidence entry names an implementation and a PHPUnit case. The checker requires a fresh passing result with assertions. A verified row covers the listed contracts. It does not imply successful calls to a live vendor. Install the native SQLite reference with a Node-compatible C++ toolchain. The database comparisons create and remove uniquely named tables on loopback services. Run the separate integration suite with `vendor/bin/phpunit integration` against disposable services configured as in CI.

## Using a provider independently

Add a Composer path repository pointing at the absolute path to `php/packages/*`, then require `molecule/api-cache-memory:^0.1`. The provider pulls in the cache core and registry. The standalone consumer check installs these packages in an empty directory.

```php
use Molecule\Bonds;
use Molecule\Core\Cache;
use Molecule\Providers\MemoryCache;

$cache = new Cache(new Bonds());
$cache->setProvider(new MemoryCache());
$cache->set('answer', 42);
```

In a scaffold, Laravel shares a registry between the container and the Bond facade. Select providers with `mlcl add --inject` or `mlcl swap`. The service providers read the injected list from `molecule.php.json`. Check `config/packages.json` for available selections and `parity.json` for verification status.

## Upload storage

Resolve `Molecule\Core\Uploads` from Laravel to receive multipart files, look up stored files and serve responses. The filesystem provider uses `FILE_UPLOAD_PATH` or `storage/app/uploads`. S3 reads `AWS_S3_BUCKET`, `AWS_S3_REGION`, optional `AWS_S3_ENDPOINT` and `AWS_S3_FORCE_PATH_STYLE`, and the SDK credential chain.

The Laravel mirror configuration requires both filesystem and S3. For a different replication policy, construct `MirrorUploads` with named storage providers and their required flags. The PHP mirror replays a temporary stream sequentially. PHP may spill large streams to temporary storage. When plaintext must stay out of temporary storage, wrap the mirror with encrypted uploads and configure PHP's multipart temporary directory accordingly.

To use encrypted uploads, inject `@molecule/api-encryption-aes` and `@molecule/api-uploads-encrypted`, supply `ENCRYPTION_KEY`, and choose `filesystem`, `s3` or `mirror` in `UPLOADS_ENCRYPTED_INNER`. The default is filesystem. Losing the key prevents recovery. Access control is the application's responsibility. Verify ownership before using a stored ID and pass the expected context when reading encrypted data.

## Database stores

Resolve `Molecule\Core\DataStore` from the Laravel container to use the injected SQLite, PostgreSQL or MySQL provider. The store accepts condition lists, including `in`, `not_in`, `is_null` and `is_not_null`. Use `like` with an SQL pattern or `ilike` for a literal substring. Both bulk mutation methods reject empty conditions.

```php
use Molecule\Core\DataStore;

$store = app(DataStore::class);
$items = $store->findMany('items', [
    'where' => [['field' => 'title', 'operator' => 'ilike', 'value' => 'notes']],
    'orderBy' => [['field' => 'id', 'direction' => 'desc']],
    'limit' => 20,
]);
```

For parameterized SQL, resolve `Molecule\Core\Database`. Its `query` method accepts PDO placeholders. A `transaction` callback receives the same database object. Store operations on its connection participate in the transaction.

## Redis queue interoperability

The Redis provider uses the published BullMQ queue prefix and message envelope. Pull reads peek at waiting jobs. Call `ack()` to remove a job. A pull `nack()` leaves the job waiting. A subscriber acknowledges on return and retries rejected work up to three attempts with exponential backoff. Keep handlers idempotent and shorter than the 30-second worker lock. The PHP worker does not renew locks during long callbacks.

Use unique, nonnumeric job IDs without colons. Queue bookkeeping names such as `delayed` and `wait` are reserved. Queues created by the earlier PHP draft used a different Redis namespace. Drain those queues with the older worker before switching.

## Sessions and task routes

The authenticated API accepts a signed JWT in the Authorization header or a session cookie. Set `AUTH_SCHEME` to customize the header label. A non-Bearer scheme disables cookie sessions. The API verifies the signature, expiry and active device before serving protected data. A successful request can refresh a session after `JWT_REFRESH_TIME` milliseconds. The user middleware defaults to 30 minutes. Signing out revokes the device and invalidates the refreshed token as well.

Inject `@molecule/api-resource-task` and run `php bin/migrate.php` to enable tasks. The API takes ownership from the authenticated session. A request for someone else’s task returns 404. Reordering skips IDs that belong to another user.

| Method | Path                 | Behavior                                                                                                                             |
| ------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| POST   | `/api/tasks`         | Accepts a required title and optional task fields. The default priority is 4.                                                        |
| GET    | `/api/tasks`         | Orders by descending priority and ascending position. Supports `completed`, `parent_id`, `due_date`, `filter`, `limit` and `offset`. |
| GET    | `/api/tasks/{id}`    | Returns one task.                                                                                                                    |
| PUT    | `/api/tasks/{id}`    | Updates supplied fields. Set `is_completed` to change the completion state.                                                          |
| POST   | `/api/tasks/reorder` | Accepts a `tasks` array of objects with `id` and `position`. Returns the number updated.                                             |
| DELETE | `/api/tasks/{id}`    | Returns 204 on success.                                                                                                              |

## Permissions

Use `app(\Molecule\Core\Permissions::class)` to manage roles and check access. The custom provider supports scoped assignments and context conditions. The default Casbin model enforces role-based permissions. It rejects scopes and conditional permissions so a conditional grant cannot silently become unconditional. Both default providers keep role metadata in memory. Configure a persistent policy adapter separately if permissions must survive process restarts.

## Hosted services

The hosted Molecule providers read `MOLECULE_API_KEY` and optionally `MOLECULE_SERVICES_URL`. Give the project key the relevant broker scope. Use HTTPS for public endpoints. Local development also accepts HTTP on loopback and private networks. For example, after injecting `@molecule/api-ai-summarization-molecule`, call `app(\Molecule\Core\AISummarization::class)->requireProvider()->summarize(['text' => $text, 'format' => 'tldr'])`. The contract suite compares published npm packages with fixture transports. A pass on those tests provides no live billing or account entitlement check.

## Database archives

Inject `@molecule/api-project-archive-external-state-sqlite`, `@molecule/api-project-archive-external-state-mysql` or `@molecule/api-project-archive-external-state-postgresql`. The providers coexist under the keys `sqlite`, `mysql` and `postgresql`. Configure each project's allowed sources in Laravel. Supply SQLite file paths or connection URLs from trusted configuration. A missing project entry prevents capture and restore. An explicit empty list means the project has no databases of that kind.

```php
config(['archive.sqlite' => ['demo' => [database_path('demo.sqlite')]]]);
$archives = app(\Molecule\Core\ProjectArchive::class);
$provider = $archives->getExternalStateProvider('sqlite');
$capture = $provider->capture(['projectId' => 'demo', 'workDir' => $privateTempDirectory]);
```

Use a fresh private work directory per operation. Only restore trusted dumps to isolated destinations. Restores run the database client's SQL and can replace existing data. Install the matching clients on the PHP worker's PATH. SQLite uses `sqlite3`, MySQL uses `mysqldump` and `mysql`, and PostgreSQL uses `pg_dump` and `pg_restore`. The integration tests create randomly named databases on loopback. For Docker services set `MOLECULE_PG_CONTAINER` and `MOLECULE_MYSQL_CONTAINER` to the service container names and run the following commands from `php/` with the test URLs configured.

```sh
tools=$(mktemp -d)
bash integration/archive-tools.sh "$tools"
PATH="$tools:$PATH" vendor/bin/phpunit integration/ArchiveLiveTest.php
```

## Password migration and provider tests

For scrypt password migration, enable the PHP scrypt extension on every worker when available. The portable Composer implementation takes substantially longer. Benchmark the configured cost before enabling migration on login routes.

The development payment capture ledger lasts for the lifetime of the provider instance. Use a persistent payment provider for production. The Amazon SES, Translate and Textract contract tests run against fixture transports and send no customer messages or documents.

The SQLite reference suite compares bookmark folders, follow lists and reaction counts with the published resource handlers. Install the dependencies under `integration/published` before running the suite. Configure reaction access policies under `reactions.policies` for private resource types.

## Notifications

Inject both `@molecule/api-resource-notification` and `@molecule/api-notification-center-database` to enable the authenticated inbox. Call `app(\Molecule\Core\NotificationCenter::class)->send($userId, $notification)` with a type, title and body. Inbox preferences control email, push and SMS globally. The separate `@molecule/api-notifications-preferences` package handles per-topic toggles at `/api/me/notification-preferences`. Its published service expects JSON objects. The reference harness decodes that column on SQLite, where the driver returns text.

## Search and monitoring

Inject `@molecule/api-search-sqlite` with an FTS5-capable SQLite build or `@molecule/api-search-postgres` with PostgreSQL. Both expose indexing, bulk indexing, filters, facets, highlighting and suggestions via `Molecule\Core\Search`. Use the selected database for indexing and recreate the index when moving between engines. The PostgreSQL reference comparison needs `MOLECULE_TEST_POSTGRESQL_URL` pointing at a disposable loopback database, including for the parity check.

Inject `@molecule/api-monitoring-default` and use `Molecule\Core\Monitoring` to register checks with the provider. Use trusted configuration for endpoint URLs. HTTP checks apply a transport timeout. Synchronous custom checks run sequentially and report timeouts after the callback returns. Set timeouts inside custom checks to bound blocking operations. The default upstream balancer keeps its round-robin cursor, cooldowns and draining state in the provider instance.

The current TypeScript memory limiter and UUID validator have newer behavior than the npm references pinned here. The suite checks both versions separately. These two packages await current npm releases before they can count toward verified parity.

## Feature flags

Inject `@molecule/api-feature-flags-database` and use `Molecule\Core\FeatureFlags` to evaluate runtime flags. The Laravel binding uses `runtime_flags` for this provider. The separate `@molecule/api-resource-feature-flag` resource mounts at `/api/flags` and stores owner-scoped records and targeting rules in `feature_flags` and `feature_flag_targeting_rules`. These packages use different models. Creating an owner-scoped record does not publish it to the runtime evaluator.

## Templates and hosted services

Compile only trusted Handlebars templates. LightnCandy compiles them to PHP. Pass untrusted values as data and keep escaping enabled. The hosted image, PDF, vault and Resend comparisons use fixture transports. Sendmail tests capture MIME locally. These checks do not deliver email, modify a remote vault or incur hosted rendering charges.

## Scheduled work

Run the default and PostgreSQL schedulers in a long-lived worker. Call `schedule` with a name, intervalMs and handler on `Molecule\Core\Scheduler`, then call `start`. Keep the Revolt event loop alive for the worker lifetime. The Cloudflare provider exposes `runDueTasks()` for an external cron trigger after startup. Synchronous handlers block other work on that loop.

Set `DATABASE_URL` for the PostgreSQL scheduler and instance leadership providers. Both require a session-affine PostgreSQL connection for advisory locks. Use a direct connection or session pooling. Release leadership and stop timers during shutdown. The contract suite uses two independent connections to a disposable PostgreSQL database to test contention and handoff.

## Project and catalog resources

The project, product, property and address bonds enable `/api/projects`, `/api/products`, `/api/properties` and `/api/addresses`. Projects and addresses belong to the authenticated user. The catalog exposes public product reads. Mutations require a verified administrator claim or permission to manage products. Property owners can publish listings and manage units, photos and amenities. Public reads require active listings. Run migrations after adding a resource.

The SQLite contract suite starts Express with the published route handlers and compares 143 requests against Laravel. It checks tenant isolation, product permissions, price and inventory bounds, Unicode validation, property visibility, slug collisions and address defaults.

## Server-sent events

Select `@molecule/api-realtime-sse` in place of `@molecule/api-realtime-ws` to serve an EventSource stream at `/sse` on the realtime worker. Configure `SSE_CORS_ORIGIN` for credentialed browser clients. Register join guards before starting the worker. Send JSON POST requests to the same endpoint with the connected client ID and matching credentials. The live test uses two clients, checks delivery and membership changes, and verifies that a second client cannot reuse an ID with different credentials.

## Queue and error reporting

Use `@molecule/api-queue-sqs` with AWS credentials and a region. Queues must exist unless you construct the provider with `autoCreateQueues` enabled. Use `createQueue` to set FIFO and redrive attributes. SQS long polling uses the synchronous AWS SDK, so dedicate a worker to the consumer. A successful handler acknowledges once. A failed handler leaves the message for retry after the visibility timeout.

The Sentry bond reads `SENTRY_DSN` and optionally `SENTRY_ENVIRONMENT` and `SENTRY_TRACES_SAMPLE_RATE`. It ignores captures without a DSN. Reset the user with `setUser(null)` between requests in long-running workers. The Sentry and SQS contract tests use isolated transports and do not contact vendor accounts.

### Device push notifications

Resolve `Molecule\Core\PushNotifications` from the container and call `sendToDevice($device, $payload)` or `sendToDevices($devices, $payload)`. The router uses an explicit `pushPlatform` when present and otherwise inspects `pushSubscription`. Register the web provider and the named FCM provider independently.

- `@molecule/api-push-notifications-web-push` uses `VAPID_EMAIL`, `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`. Keep the private key server-side. The default transport requires a public IPv4 address and HTTPS.
- `@molecule/api-push-notifications-molecule` delegates web delivery to the hosted service with `MOLECULE_API_KEY` and optional `MOLECULE_SERVICES_URL`.
- `@molecule/api-push-notifications-fcm` uses `FCM_SERVICE_ACCOUNT_JSON` or the separate `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL` and `FCM_PRIVATE_KEY` values. APNs requires an application-supplied native provider.

Run `vendor/bin/phpunit --filter PushTest` to compare provider routing, headers, token exchange and errors. The tests use temporary keys, decrypt encrypted Web Push messages in Node and verify signatures without sending notifications to actual devices.

### Signed webhook delivery

Select `@molecule/api-webhook-http` for direct delivery or `@molecule/api-webhook-queue` for deferred delivery. Register subscriptions through `Molecule\Core\Webhook`. Both providers keep registrations and logs in process memory. Re-register subscriptions at startup or load them from application storage. Signed requests use the hex HMAC-SHA256 of the raw body. The default transport pins a public address and disables redirects and proxies.

Direct delivery retains the delivery key across retries and logs each attempt. The queue returns 202 and records the final result after retries with capped exponential backoff. It drains at PHP shutdown. In a long-lived worker call `drain()` on the queued provider after each unit of work. Concurrent transfers share a worker and retry sleeps may delay other pending transfers. The queue cannot survive a process crash.
