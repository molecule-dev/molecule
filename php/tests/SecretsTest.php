<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Client\Factory;
use Molecule\Bonds;
use Molecule\Core\Secrets;
use Molecule\Providers\ConsoleLogger;
use Molecule\Providers\Doppler;
use Molecule\Providers\Secrets as Provider;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class SecretsTest extends TestCase
{
    /** @return array<string,mixed> */
    private static function reference(): array
    {
        $node = new Process(['node', __DIR__.'/published/secret-report.mjs']);

        return json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
    }

    public function test_report(): void
    {
        $registry = new Bonds;
        $logs = [];
        $registry->bond('logger', new ConsoleLogger(static function (string $level, array $args) use (&$logs): void {
            $logs[] = $args[0];
        }));
        $core = new Secrets($registry);
        $defs = [['key' => 'TEST_1', 'pattern' => '^[0-9]+$'], ['key' => 'TEST_2', 'required' => false], ['key' => 'TEST_3', 'description' => 'demo', 'helpUrl' => 'https://example.test'], ['key' => 'TEST_4', 'default' => 'default'], ['key' => 'TEST_5', 'pattern' => '^ok$']];
        $keys = array_column($defs, 'key');
        $config = [$core->hasProvider(), $core->getProvider(), $core->getSecretDefinitions(['JWT_PRIVATE_KEY', 'JWT_PUBLIC_KEY', 'NODE_ENV', 'PORT', 'APP_URL', 'unknown'])];
        $core->registerSecrets($defs);
        $core->registerProvisioner((object) ['service' => 'fixture', 'secrets' => $defs]);
        $provider = new class implements Provider
        {
            public function isAvailable(): bool
            {
                return true;
            }

            public function get(string $key): ?string
            {
                return match ($key) {
                    'TEST_1' => '0','TEST_5' => 'invalid',default => null
                };
            }

            /** @param list<string> $keys
             * @return array<string,string|null> */
            public function getMany(array $keys): array
            {
                return array_combine($keys, array_map($this->get(...), $keys));
            }
        };
        $core->setProvider($provider);
        array_push($config, $core->getSecretDefinitions($keys), ((array) $core->getProvisionerForSecret($keys[1]))['service'], count($core->getAllProvisioners()), $core->hasProvider(), $core->getProvider() === $provider, $core->getRequired($keys[0]), $core->validate($defs), $core->isConfigured($defs));
        try {
            $core->getRequired($keys[1]);
            self::fail('Required value missing');
        } catch (\RuntimeException $e) {
            $config[] = $e->getMessage();
        }
        $report = $core->buildConfigReport($keys);
        $config[] = $core->logConfigReport($report);
        $config[] = $logs;
        $err = $core->configNotConfiguredError($keys[2], 'sample');
        $config[] = [$err->getMessage(), $err->statusCode, $err->errorKey];
        try {
            $core->resolveAll($keys);
            $config[] = getenv($keys[0]);
        } finally {
            foreach ([$keys[0], $keys[4]] as $key) {
                putenv($key);
                unset($_ENV[$key],$_SERVER[$key]);
            }
        }
        self::assertSame(self::reference()['config'], $config);
    }

    public function test_doppler(): void
    {
        $http = new Factory;
        $http->fakeSequence()->push(['sample' => 'first'])->pushStatus(200)->push(['sample' => 'second'])->pushStatus(200)->pushStatus(403)->pushStatus(500)->push(['sample' => 'restored'])->push(['sample' => 42]);
        $d = new Doppler($http, 'fixture', false, 'sample', 'dev');
        $results = [$d->get('sample'), $d->get('sample')];
        $d->set('sample', 'second');
        $results[] = $d->get('sample');
        $d->delete('sample');
        $results[] = $d->isAvailable();
        try {
            $d->get('sample');
            self::fail('Access denied');
        } catch (\RuntimeException $e) {
            $results[] = $e->getMessage();
        }
        array_push($results, $d->isAvailable(), $d->get('sample'), $d->isAvailable());
        $requests = [];
        foreach ($http->recorded() as [$request]) {
            $requests[] = [$request->url(), $request->method(), $request->method() === 'POST' ? $request->data() : null];
        }
        $results[] = $requests;
        self::assertSame(self::reference()['doppler'], $results);
    }
}
