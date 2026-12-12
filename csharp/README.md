# Molecule for ASP.NET Core

This .NET 10 solution is a work in progress. [PARITY.md](PARITY.md) summarizes coverage by group. [The inventory](parity.json) links each port to its implementation and contract tests. Check a package’s status before depending on it. A provider interface and a concrete vendor implementation have separate entries.

## Run locally

From the repository’s `csharp` directory, run the following commands with the .NET 10 SDK, Node 24 and Python 3 available.

```sh
npm ci --prefix reference --ignore-scripts
dotnet build -warnaserror
dotnet test --no-build --filter FullyQualifiedName~UserTests
ASPNETCORE_ENVIRONMENT=Development dotnet run --no-launch-profile --project Molecule.Api
```

With the default settings, the API listens on `http://127.0.0.1:4000` and serves `GET /health`. Development creates a local SQLite database and persists signing keys under the API’s ignored `.keys/development` directory. Outside development, supply an RSA key of at least 2048 bits through `JWT_PRIVATE_KEY` or the environment-specific directory under `JWT_KEYS_DIR`. Keep private keys out of source control.

To use PostgreSQL, set `DatabaseProvider=postgresql` and supply `ConnectionStrings__Database` through your environment. Use a dedicated test database for contract runs. The API initializes its tables on startup.

## Select a provider

`Molecule.Core` defines the contracts and registers facades with ASP.NET Core dependency injection. `Molecule.Api` selects providers from the `injected` configuration array. For example, set `injected__0=@molecule/api-queue-memory` for local work. For RabbitMQ, change that entry to `@molecule/api-queue-rabbitmq` and configure `RABBITMQ_URL`. Resolve the same `QueueApi` in both cases.

```csharp
var queues = app.Services.GetRequiredService<QueueApi>();
var queue = queues.ManagedQueue("jobs");
await queue.SendAsync(new() { ["body"] = "example" });
var batch = await queue.ReceiveAsync(new() { ["maxMessages"] = 1 });
foreach (var delivery in batch)
{
    var message = delivery!.AsObject();
    Console.WriteLine(message["body"]);
    await queue.AckAsync(message);
}
```

To add another provider in a custom host, call `services.AddMolecule()` and register the implementation with `AddBond` or `AddBondFactory`. Factories resolve a keyed singleton through the container and let the container dispose it. Register one active singleton per category. Named registrations additionally take a provider name.

## Verify the port

The OCR contract uses the shared Rust PNG fixture and compares native Tesseract to the published JavaScript worker. On Ubuntu install `tesseract-ocr` and `tesseract-ocr-eng`. Set `MOL_TESSDATA` if `eng.traineddata` lives outside `/usr/share/tesseract-ocr/5/tessdata`. The current C# Tesseract provider accepts PNG input up to 8 MiB and 20 million pixels. Sendmail tests use a temporary local executable and never submit messages to a mail server.

The [CI workflow](../.github/workflows/ci.yml) defines the service versions, ports, and test environment variables in `csharp-parity`. Use isolated instances of PostgreSQL with pgvector, MySQL, Redis, Memcached, RabbitMQ, Meilisearch, Typesense, Chroma, MinIO and Mailpit. The live tests write disposable records, queues, and collections. Set `MOLECULE_LIVE_SERVICES=1` and the workflow’s `MOLECULE_TEST_*` settings before running the full suite.

```sh
dotnet format --verify-no-changes
dotnet build -warnaserror
python3 scripts/sync-providers.py --check
node scripts/sync-ai-prompts.mjs --check
node scripts/sync-plurals.mjs --check
node scripts/sync-secret-definitions.mjs --check
node scripts/sync-catalogs.mjs --check
dotnet test --no-build --logger 'trx;LogFileName=contracts.trx' --results-directory TestResults
python3 scripts/parity.py --check --results TestResults/contracts.trx
```

The xUnit suite runs Node reference programs against pinned published npm packages. Model responses and many vendor requests use local fixtures. To run read-only metadata checks with credentials supplied by the environment, use `MOLECULE_VENDOR_LIVE=1 dotnet test --filter FullyQualifiedName~VendorAccessTests`. The AWS checks call Translate ListLanguages and SES GetAccount in us-east-1. Passing a metadata check alone does not establish parity for the vendor bond.

After merging changes from main, review TypeScript source and package versions. Update the exact npm pins, the port and its tests together. Run the relevant sync commands without `--check` to regenerate assets. Shared catalog files live under `rust/crates` and are embedded into the .NET assembly. Record test evidence in `parity-evidence.json`, regenerate the inventory with `python3 scripts/parity.py`, then run all gates above. Leave incomplete ports marked partial.

## Account and service configuration

Inject `@molecule/api-rate-limit-memory` or `@molecule/api-rate-limit-redis` to throttle public authentication and password changes. A public account has 10 attempts per 15 minutes. The shared IP allowance is 60. The Redis implementation uses a sliding window, and the in-process implementation uses a fixed window. Set `REDIS_CONNECTION` for the shared Redis client. Without an injected limiter, the user routes follow the TypeScript package’s unthrottled fallback.

Password recovery requires an email transport. Set `SITE_ORIGIN`, `APP_NAME`, and `EMAIL_FROM` for recovery messages. Only the SHA-256 digest of a one-hour token is stored. A successful reset consumes the token and invalidates every session for that account in one transaction.

For vector search, select one of `@molecule/api-ai-vector-store-memory`, `@molecule/api-ai-vector-store-pgvector`, or `@molecule/api-ai-vector-store-chroma`. The PostgreSQL bond accepts `ConnectionStrings__Vectors`, then `ConnectionStrings__Database`, then `DATABASE_URL`. Its database must support pgvector. Cosine scores follow each provider’s published scale.

### Two-factor authentication

Inject `@molecule/api-two-factor-otplib` to mount `POST /api/users/{id}/verify-two-factor`. Send `action` as `setup` to enroll, then `enable` or `disable` with a six-digit `token`. When login returns HTTP 206, repeat the login with `twoFactorToken`. With rate limiting enabled the settings endpoint permits five attempts per account per 15 minutes.

The native provider uses RFC 6238, QRCoder and ASP.NET Core Data Protection. Persist the Data Protection key ring separately from the account database, share it between replicas, protect it at rest and include it in recovery procedures. Losing those keys makes existing encrypted factors unreadable. Keep QR codes, enrollment URLs and secrets out of logs.

## Data access

Resolve `DatabaseApi` for parameterized CRUD, presence checks for installed providers and nested `WithTransaction` calls. An exception in the outer transaction rolls back its changes. Bulk updates and deletes require a nonempty condition array. Supply an options object with a `where` array for `FindMany`. Use `ilike` for a literal substring search and `like` for an application-defined pattern.

The API's SQLite and PostgreSQL registrations include this store alongside the account context. A custom host can call `services.AddMolecule().AddSqlStore(SqlDialect.MySql, connection)` for the MySQL data store. The account context still supports SQLite and PostgreSQL only. Migration translation and driver-specific pool options remain incomplete.

## Realtime rooms

Inject `@molecule/api-realtime-ws` to enable `/api/realtime`. A valid session is required. Set `MOLECULE_REALTIME_ORIGIN` to the exact browser origin, including its scheme and port. The scaffold denies client-initiated room joins by default. Set `MOLECULE_REALTIME_PUBLIC_ROOMS=1` only for rooms that all signed-in users may join. Register additional authorization checks through `Realtime.OnJoinRequest` before serving private data. A failed or throwing guard denies the join.

The server accepts `molecule:join`, `molecule:leave` and `molecule:room-send`. The latter invokes application message handlers only for members. To deliver a message, the application calls `Broadcast` or `SendTo`. Membership and presence are local to the process.

## Transcript import

Inject `@molecule/api-agent-transcript-autodetect` or an individual reader such as `@molecule/api-agent-transcript-codex`. Resolve `AgentTranscriptApi` from `Molecule.Core.Delegates` and pass a JSON element with `text` and optional `fileName` to `CanReadTranscript` and `ReadTranscript`. A reader returns turn text and file changes as data. It never writes the imported paths or runs commands.

## Session and payment providers

The host defaults to RSA session tokens. Inject `@molecule/api-jwt-webcrypto` with an independent, randomly generated `JWT_SECRET` of at least 32 bytes to use HS256. Rotating this secret invalidates existing tokens.

Configure `PaymentPlans` as an array of objects with `PlanKey`, `PlatformKey` and `PlatformProductId` to install a plan catalog and database-backed purchase records. Use an empty plan key for the free tier. The provider and transaction ID form the unique purchase key. The capture payment provider is a local simulator. Set `PAYMENTS_CAPTURE_WEBHOOK_SECRET` for signed local notifications. Other notification providers require `PAYMENT_NOTIFICATION_SECRET` unless they authenticate their own webhooks. Keep receipt data and secrets out of logs.

The simple translation provider implements scoped dictionaries, English fallback and CLDR cardinal rules. Formatting dates, relative times, lists and numbers remains incomplete. Regenerate the native rules with `node scripts/sync-plurals.mjs` after updating the pinned CLDR data.
