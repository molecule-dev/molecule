# PHP backend

This Laravel application uses PHP 8.4 and Composer 2. Run these commands from this directory with Node 24, Python 3 and the PHP extensions listed in the php-parity workflow.

```sh
composer install
npm ci --prefix tests/published --ignore-scripts
composer check
for script in scripts/*.mjs; do node "$script" --check || exit 1; done
python3 scripts/parity.py --check
```

The parity inventory uses the repository's API workspaces. Each evidence entry names an implementation and a PHPUnit case. The checker requires a fresh passing result with assertions. A verified row covers the listed contracts. It does not imply successful calls to a live vendor. Run the separate integration suite with `vendor/bin/phpunit integration` against disposable services configured as in CI.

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
