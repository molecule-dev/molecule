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
