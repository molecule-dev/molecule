<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Providers\Totp;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class TotpTest extends TestCase
{
    public function test_totp(): void
    {
        $totp = new Totp;
        $secret = $totp->generateSecret();
        self::assertNotSame($secret, $totp->generateSecret());
        self::assertMatchesRegularExpression('/^[A-Z2-7]+$/D', $secret);
        $args = ['secret' => $secret, 'service' => 'Acme & Co', 'username' => 'a+b@example.test'];
        $urls = $totp->getUrls($args);
        $node = new Process(['node', __DIR__.'/published/totp.mjs']);
        $ref = json_decode($node->setInput(json_encode($args + $urls, JSON_THROW_ON_ERROR))->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertSame($ref['size'], strlen($secret));
        $provider = new Totp(static fn (): int => $ref['epoch']);
        foreach ($ref['cases'] as $case) {
            try {
                $data = $case['data'];
                $result = $provider->verify([
                    'secret' => $data['secret'] ?? $secret, 'token' => $data['token'], 'afterTimeStep' => $data['afterTimeStep'] ?? null,
                    'epochTolerance' => $data['epochTolerance'] ?? [60, 30],
                ]);
                self::assertArrayHasKey('result', $case);
                self::assertSame($case['result'], $result);
            } catch (\RuntimeException $error) {
                self::assertSame($case['error'] ?? null, $error->getMessage());
            }
        }
    }
}
