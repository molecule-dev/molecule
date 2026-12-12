<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Client\Factory;
use Illuminate\Http\Client\Request;
use Molecule\Bonds;
use Molecule\Core\FxRates;
use Molecule\Providers\Ecb;
use Molecule\Providers\MemoryCache;
use Molecule\Providers\OpenExchange;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class FxProviderTest extends TestCase
{
    public function test_ecb(): void
    {
        $this->compare('ecb');
    }

    public function test_openexchange(): void
    {
        $this->compare('openexchange');
    }

    private function compare(string $kind): void
    {
        $ref = json_decode((new Process(['node', __DIR__.'/published/fx.mjs']))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        $scenario = array_column($ref['scenarios'], null, 'kind')[$kind];
        $requests = [];
        $http = new Factory;
        $http->preventStrayRequests();
        $http->fake(static function (Request $request) use (&$requests, $ref, $kind) {
            $url = $request->url();
            self::assertStringStartsWith('https://example.test/', $url);
            $path = substr($url, strlen('https://example.test'));
            if ($kind === 'openexchange') {
                self::assertStringEndsWith('app_id=fixture', $path);
                $path = substr($path, 0, -strlen('?app_id=fixture'));
            }
            $requests[] = [$path, $request->header('Accept')[0]];

            return Factory::response($ref['feeds'][$path] ?? '', isset($ref['feeds'][$path]) ? 200 : 404);
        });
        $bonds = new Bonds;
        $bonds->bond('cache', new MemoryCache);
        $newProvider = static fn () => $kind === 'ecb' ? new Ecb($http, $bonds, 'https://example.test') : new OpenExchange($http, $bonds, 'https://example.test', 'fixture');
        $fx = new FxRates($bonds);
        $fx->setProvider($newProvider());
        foreach ($scenario['cases'] as $case) {
            try {
                $value = $fx->{$case['method']}(...$case['args']);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], json_decode(json_encode($value, JSON_THROW_ON_ERROR), true, flags: JSON_THROW_ON_ERROR));
            } catch (\RuntimeException $e) {
                self::assertSame($case['error'] ?? null, $e->getMessage());
            }
        }
        $rates = $fx->getDailyRates();
        $fx->setProvider($newProvider());
        self::assertSame($rates, $fx->getDailyRates());
        self::assertSame($scenario['requests'], $requests);
    }
}
