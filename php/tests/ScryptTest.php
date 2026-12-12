<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Bonds;
use Molecule\Core\Password;
use Molecule\Providers\Scrypt;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class ScryptTest extends TestCase
{
    public function test_cross_verification(): void
    {
        $provider = new Password(new Bonds);
        $provider->setProvider(new Scrypt);
        $password = 'démo 👋'.str_repeat('a', 30);
        $native = $provider->hash($password, 12);
        $legacy = password_hash($password, PASSWORD_BCRYPT, ['cost' => 4]);
        $node = new Process(['node', __DIR__.'/published/scrypt.mjs']);
        $node->setInput(json_encode(compact('password', 'native', 'legacy'), JSON_THROW_ON_ERROR));
        $ref = json_decode($node->mustRun()->getOutput(), true, flags: JSON_THROW_ON_ERROR);
        self::assertCount(10, $ref['comparisons']);
        self::assertTrue($ref['comparisons'][0][1]);
        self::assertNotSame($native, $ref['hash']);
        self::assertTrue($provider->compare($password, $ref['hash']));
        self::assertFalse($ref['wrong']);
        self::assertFalse($provider->compare('wrong', $native));
        foreach ($ref['comparisons'] as [$encoded,$ok]) {
            self::assertSame($ok, $provider->compare($password, $encoded));
        }
    }
}
