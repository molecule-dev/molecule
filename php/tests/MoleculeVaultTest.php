<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Illuminate\Http\Client\Factory;
use Molecule\Providers\MoleculeVault;
use PHPUnit\Framework\Attributes\RunInSeparateProcess;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class MoleculeVaultTest extends TestCase
{
    #[RunInSeparateProcess]
    public function test_vault(): void
    {
        $node = new Process(['node', __DIR__.'/published/vault.mjs'], null, ['LOG_LEVEL' => 'silent']);
        $cases = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(20, $cases);
        putenv('PHP_TEST_VAULT_A=fallback');
        putenv('PHP_TEST_VAULT_B');
        $clock = 0;
        $http = new Factory;
        $http->preventStrayRequests();
        $sequence = $http->fakeSequence('https://vault.example.test/*');
        foreach ($cases as $case) {
            if (isset($case['request'])) {
                $sequence->push($case['payload'], $case['status']);
            }
        }
        $provider = new MoleculeVault($http, ['token' => 'fixture', 'appId' => 'sample', 'vaultUrl' => 'https://vault.example.test'], 50, true, static function () use (&$clock): int {
            return $clock;
        });
        $n = 0;
        foreach ($cases as $case) {
            $clock = $case['clock'];
            $method = $case['method'];
            try {
                $result = $provider->$method(...$case['args']);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], $method === 'getMany' ? array_values($result) : $result);
            } catch (\RuntimeException|\InvalidArgumentException $e) {
                self::assertSame($case['error'] ?? null, $e->getMessage());
            }
            self::assertSame($case['environment'], getenv('PHP_TEST_VAULT_B') ?: null);
            if (isset($case['request'])) {
                $request = $http->recorded()[$n++][0];
                self::assertTrue($request->hasHeader('Authorization', 'Bearer fixture'));
                self::assertTrue($request->hasHeader('X-Molecule-App-Id', 'sample'));
                self::assertSame($case['request'], ['url' => $request->url(), 'method' => $request->method(), 'body' => $request->body() === '' ? null : $request->data()]);
            }
            self::assertCount($n, $http->recorded());
        }
    }
}
